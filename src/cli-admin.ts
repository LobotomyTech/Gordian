import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CliUsageError, optList, optString, type CliInvocation } from "./cli-args.js";
import { loadCliStore } from "./cli-state.js";
import { ControlApiError, type GordianDaemon } from "./daemon/daemon.js";
import { IMPORT_ITEMS } from "./electron/contracts.js";
import type {
  ApprovalDecision,
  ApprovalKind,
  ApprovalPolicy,
  ApprovalPolicyAction,
  BackgroundSettings,
  ChromeSourceProfile,
  ImportRequest
} from "./electron/contracts.js";
import type { BrowserStateSnapshot, TaskSpaceInfo } from "./electron/types.js";

const APPROVAL_KINDS: readonly ApprovalKind[] = [
  "download",
  "permission",
  "dialog",
  "file-chooser",
  "basic-auth",
  "certificate",
  "beforeunload",
  "external-protocol",
  "print",
  "device",
  "client-certificate"
];
const POLICY_ACTIONS: readonly ApprovalPolicyAction[] = ["ask", "allow", "deny"];
const IMPORT_TIMEOUT_MS = 180_000;
const DEFAULT_APPROVAL_WAIT_MS = 30_000;
const HTTP_REQUEST_TIMEOUT = 408;
const HTTP_CONFLICT = 409;

const print = (value: unknown): void => console.log(JSON.stringify(value, null, 2));

function query(params: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, value);
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

function oneOf<T extends string>(value: string, allowed: readonly T[], what: string, cmd: string): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new CliUsageError(`Unknown ${what} "${value}" (expected ${allowed.join("|")}).`, cmd);
  }
  return value as T;
}

/** `--space` accepts a name or id; the approval/download routes filter by id. */
async function resolveSpaceId(daemon: GordianDaemon, ref: string | undefined): Promise<string | undefined> {
  if (ref === undefined) return undefined;
  const res = await daemon.controlRequest<{ taskSpace: TaskSpaceInfo }>(
    "GET",
    `/v1/taskspaces/${encodeURIComponent(ref)}`
  );
  return res.taskSpace.spaceId;
}

async function runApprovals(inv: CliInvocation, daemon: GordianDaemon, waitMs: number | undefined): Promise<number> {
  const [sub, id] = inv.positionals;
  const filter = async () => ({
    spaceId: await resolveSpaceId(daemon, optString(inv, "space")),
    tabId: optString(inv, "tab")
  });
  if (sub === "list") {
    print(await daemon.controlRequest("GET", `/v1/approvals${query(await filter())}`));
    return 0;
  }
  if (sub === "history") {
    print(await daemon.controlRequest("GET", `/v1/approvals/history${query({ limit: optString(inv, "limit") })}`));
    return 0;
  }
  if (sub === "allow" || sub === "deny") {
    const decision: ApprovalDecision & { by: "agent" } = { decision: sub, by: "agent" };
    const text = optString(inv, "text");
    const files = optList(inv, "files").flatMap((f) => f.split(",")).filter(Boolean);
    const savePath = optString(inv, "save-path");
    if (text !== undefined) decision.promptText = text;
    if (files.length > 0) decision.files = files.map((f) => path.resolve(f));
    if (savePath !== undefined) decision.savePath = path.resolve(savePath);
    const device = optString(inv, "device");
    const certificate = optString(inv, "certificate");
    const username = optString(inv, "username");
    if (device !== undefined) decision.deviceId = device;
    if (certificate !== undefined) decision.certificateFingerprint = certificate;
    // The password is read from GORDIAN_AUTH_PASSWORD so it never shows up in the process list.
    if (username !== undefined) {
      decision.username = username;
      decision.password = process.env.GORDIAN_AUTH_PASSWORD ?? "";
    }
    print(await daemon.controlRequest("POST", `/v1/approvals/${encodeURIComponent(id!)}/resolve`, decision));
    return 0;
  }
  // wait: the server holds the request until something needs a decision.
  const timeoutMs = waitMs ?? DEFAULT_APPROVAL_WAIT_MS;
  const kind = optString(inv, "kind");
  const body = {
    ...(await filter()),
    ...(kind !== undefined ? { kind: oneOf(kind, APPROVAL_KINDS, "kind", "approvals") } : {}),
    timeoutMs
  };
  try {
    print(await daemon.controlRequest("POST", "/v1/approvals/wait", body, { longPollMs: timeoutMs }));
    return 0;
  } catch (err) {
    if (err instanceof ControlApiError && err.status === HTTP_REQUEST_TIMEOUT) {
      throw new Error(`Nothing needed a decision within ${timeoutMs}ms.`);
    }
    throw err;
  }
}

async function runPolicy(inv: CliInvocation, daemon: GordianDaemon): Promise<number> {
  const [sub, kindArg, actionArg] = inv.positionals;
  const current = await daemon.controlRequest<ApprovalPolicy>("GET", "/v1/policy");
  if (sub === "get") {
    print(current);
    return 0;
  }
  const kind = oneOf(kindArg!, APPROVAL_KINDS, "kind", "policy");
  const action = oneOf(actionArg!, POLICY_ACTIONS, "action", "policy");
  const audience = oneOf(optString(inv, "for") ?? "agent", ["agent", "human"] as const, "--for value", "policy");
  // Send the whole per-audience table so a shallow server-side merge cannot drop other kinds.
  const patch: Partial<ApprovalPolicy> = { [audience]: { ...current[audience], [kind]: action } };
  print(await daemon.controlRequest("POST", "/v1/policy", patch));
  return 0;
}

async function resolveImportSource(daemon: GordianDaemon, source: string): Promise<string> {
  if (existsSync(source) && statSync(source).isDirectory()) {
    return path.resolve(source);
  }
  const { sources } = await daemon.controlRequest<{ sources: ChromeSourceProfile[] }>("GET", "/v1/import/sources");
  const wanted = source.toLowerCase();
  const matches = sources.filter(
    (s) => s.displayName.toLowerCase() === wanted || s.directoryName.toLowerCase() === wanted
  );
  if (matches.length === 1) return matches[0]!.dir;
  const names = sources.map((s) => `"${s.displayName}" (${s.directoryName})`).join(", ") || "none found";
  throw new Error(
    matches.length > 1
      ? `"${source}" matches several Chrome profiles; pass the directory instead. Available: ${names}`
      : `No Chrome profile named "${source}". Available: ${names}`
  );
}

async function runProfileImport(inv: CliInvocation, daemon: GordianDaemon): Promise<number> {
  const to = optString(inv, "to");
  const newName = optString(inv, "new");
  if ((to === undefined) === (newName === undefined)) {
    throw new CliUsageError("Pass exactly one of --to <profileId> or --new <name>.", "profile");
  }
  const itemsArg = optString(inv, "items");
  const items = itemsArg
    ? itemsArg.split(",").map((i) => oneOf(i.trim(), IMPORT_ITEMS, "import item", "profile"))
    : [...IMPORT_ITEMS];
  const request: ImportRequest = {
    sourceDir: await resolveImportSource(daemon, optString(inv, "source")!),
    items,
    ...(to !== undefined ? { targetProfileId: to } : {}),
    ...(newName !== undefined ? { newProfileName: newName } : {})
  };
  print(await daemon.controlRequest("POST", "/v1/import", request, { timeoutMs: IMPORT_TIMEOUT_MS }));
  return 0;
}

/** Profile subcommands that need the running app. Returns undefined for the others. */
export async function runProfileAdmin(inv: CliInvocation, daemon: GordianDaemon): Promise<number | undefined> {
  const [sub, id] = inv.positionals;
  if (sub === "delete") {
    const state = await daemon.controlRequest<BrowserStateSnapshot>("DELETE", `/v1/profiles/${encodeURIComponent(id!)}`);
    print({ deleted: id, activeProfileId: state.activeProfileId, profiles: state.profiles.map((p) => p.id) });
    return 0;
  }
  if (sub === "sources") {
    print(await daemon.controlRequest("GET", "/v1/import/sources"));
    return 0;
  }
  if (sub === "logins") {
    const path = `/v1/profiles/${encodeURIComponent(id!)}/logins${query({ origin: optString(inv, "origin") })}`;
    print(await daemon.controlRequest("GET", path));
    return 0;
  }
  if (sub === "import" && optString(inv, "source") !== undefined) {
    return runProfileImport(inv, daemon);
  }
  return undefined;
}

async function currentTabId(inv: CliInvocation, daemon: GordianDaemon): Promise<string> {
  const store = await loadCliStore(daemon.stateDir);
  const bucket = store.tasks[optString(inv, "task") ?? store.activeTask];
  if (bucket?.activeTabId) return bucket.activeTabId;
  const state = await daemon.controlRequest<BrowserStateSnapshot>("GET", "/v1/state");
  if (!state.activeTabId) throw new Error("No open tab to fill. Open the sign-in page first.");
  return state.activeTabId;
}

async function runBackground(inv: CliInvocation, daemon: GordianDaemon): Promise<number> {
  const [sub] = inv.positionals;
  const settings =
    sub === "status"
      ? await daemon.controlRequest<BackgroundSettings>("GET", "/v1/background")
      : await daemon.controlRequest<BackgroundSettings>("POST", "/v1/background", { runInBackground: sub === "on" });
  print(settings);
  return 0;
}

/** `guide` shows the person a panel that walks them through Full Disk Access; it needs a window. */
async function runAccess(inv: CliInvocation, daemon: GordianDaemon): Promise<number> {
  const [sub] = inv.positionals;
  if (sub === "guide") {
    try {
      print(await daemon.controlRequest("POST", "/v1/permissions/guide"));
    } catch (err) {
      if (err instanceof ControlApiError && err.status === HTTP_CONFLICT) {
        console.error(`gordian: ${err.message}`);
        return 1;
      }
      throw err;
    }
    return 0;
  }
  print(await daemon.controlRequest("GET", "/v1/permissions"));
  return 0;
}

/** Runs the stdio MCP server built next to this CLI, wiring stdio straight through. */
export async function runMcp(inv: CliInvocation, stateDir: string): Promise<number> {
  const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), "mcp", "main.js");
  if (!existsSync(entry)) {
    throw new Error(`The MCP server is not part of this build (missing ${entry}). Run \`npm run build\`.`);
  }
  const child = spawn(process.execPath, [entry, ...inv.rest], {
    stdio: "inherit",
    env: { ...process.env, GORDIAN_STATE_DIR: stateDir }
  });
  return new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

/** Commands added for approvals, downloads, logins and background mode. */
export async function runAdminCommand(
  inv: CliInvocation,
  daemon: GordianDaemon,
  waitMs: number | undefined
): Promise<number | undefined> {
  switch (inv.command) {
    case "approvals":
      return runApprovals(inv, daemon, waitMs);
    case "policy":
      return runPolicy(inv, daemon);
    case "downloads": {
      const filter = { spaceId: await resolveSpaceId(daemon, optString(inv, "space")), tabId: optString(inv, "tab") };
      print(await daemon.controlRequest("GET", `/v1/downloads${query(filter)}`));
      return 0;
    }
    case "login": {
      const tabId = await currentTabId(inv, daemon);
      const username = optString(inv, "username");
      const body = username !== undefined ? { username } : {};
      print(await daemon.controlRequest("POST", `/v1/tabs/${encodeURIComponent(tabId)}/fill-login`, body));
      return 0;
    }
    case "background":
      return runBackground(inv, daemon);
    case "access":
      return runAccess(inv, daemon);
    default:
      return undefined;
  }
}
