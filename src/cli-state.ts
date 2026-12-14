import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { WebSocketCdpClient } from "./cdp/client.js";
import { injectCookiesViaCdp } from "./context/cookie-import.js";
import type { SeedCookie } from "./context/isolation.js";
import type { GordianDaemon } from "./daemon/daemon.js";
import type { TabInfo, TaskSpaceInfo } from "./electron/types.js";
import { PermissionPolicyEngine } from "./permissions/policy.js";
import { GordianPage, type PersistedRefEntry } from "./runtime/page.js";
import { GordianRuntime, type CreateTaskOptions, type TaskSession } from "./runtime/gordian.js";

export interface CliTabEntry {
  tabId: string;
  targetId: string;
  label?: string;
  url?: string;
}

export interface CliTaskBucket {
  spaceId: string;
  profileId: string;
  browserContextId: string;
  activeTargetId?: string | undefined;
  activeTabId?: string | undefined;
  tabs: CliTabEntry[];
  lastRefs?: PersistedRefEntry[] | undefined;
}

export interface CliStoreState {
  activeTask: string;
  tasks: Record<string, CliTaskBucket>;
}

export interface ParsedCliArgs {
  positionals: string[];
  flags: Map<string, string[]>;
  booleans: Set<string>;
}

const VALUE_FLAGS = new Set([
  "--state-dir",
  "--profile",
  "--extension",
  "--from",
  "--name",
  "--source-dir",
  "--safe-storage-password-env",
  "--task",
  "--scope",
  "--root",
  "--port",
  "--host",
  "--ttl",
  "-e",
  "--eval"
]);

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("-")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        const key = token.slice(0, eqIdx);
        const val = token.slice(eqIdx + 1);
        const arr = flags.get(key) ?? [];
        arr.push(val);
        flags.set(key, arr);
        continue;
      }
      if (VALUE_FLAGS.has(token) && i + 1 < argv.length) {
        const arr = flags.get(token) ?? [];
        arr.push(argv[++i]!);
        flags.set(token, arr);
        continue;
      }
      booleans.add(token);
      continue;
    }
    positionals.push(token);
  }

  return { positionals, flags, booleans };
}

export function getCliFlag(parsed: ParsedCliArgs, name: string): string | undefined {
  const vals = parsed.flags.get(name);
  return vals && vals.length > 0 ? vals[vals.length - 1] : undefined;
}

export function getCliFlags(parsed: ParsedCliArgs, name: string): string[] {
  return parsed.flags.get(name) ?? [];
}

export function hasCliFlag(parsed: ParsedCliArgs, name: string): boolean {
  return parsed.booleans.has(name) || parsed.flags.has(name);
}

function storeFilePath(stateDir: string): string {
  return path.join(stateDir, "cli-tasks.json");
}

function profileMetaPath(stateDir: string): string {
  return path.join(stateDir, "profile.json");
}

export async function loadActiveProfileName(stateDir: string): Promise<string | undefined> {
  const file = profileMetaPath(stateDir);
  if (!existsSync(file)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as { profile?: unknown };
    return typeof parsed.profile === "string" && parsed.profile.length > 0
      ? parsed.profile
      : undefined;
  } catch {
    return undefined;
  }
}

export async function saveActiveProfileName(stateDir: string, profileName: string): Promise<void> {
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    profileMetaPath(stateDir),
    JSON.stringify({ profile: profileName }, null, 2),
    "utf8"
  );
}

export async function loadCliStore(stateDir: string): Promise<CliStoreState> {
  const file = storeFilePath(stateDir);
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as CliStoreState;
      if (parsed && typeof parsed.tasks === "object") {
        return parsed;
      }
    } catch {
      // Recreate cleanly on corrupt store.
    }
  }
  return { activeTask: "default", tasks: {} };
}

export async function saveCliStore(stateDir: string, store: CliStoreState): Promise<void> {
  await mkdir(stateDir, { recursive: true });
  await writeFile(storeFilePath(stateDir), JSON.stringify(store, null, 2), "utf8");
}

export async function clearCliStore(stateDir: string): Promise<void> {
  await rm(storeFilePath(stateDir), { force: true });
}

export async function seedDefaultProfileCookiesIfNeeded(
  userDataDir: string,
  cdp: WebSocketCdpClient
): Promise<number> {
  const cookieFile = path.join(userDataDir, "gordian-cookies.json");
  if (!existsSync(cookieFile)) {
    return 0;
  }
  const raw = await readFile(cookieFile, "utf8");
  const digest = createHash("sha256").update(raw).digest("hex");
  const markerPath = path.join(userDataDir, ".gordian-cookies-seeded.json");
  if (existsSync(markerPath)) {
    try {
      const marker = JSON.parse(await readFile(markerPath, "utf8")) as { digest?: string };
      if (marker.digest === digest) {
        return 0;
      }
    } catch {
      // Re-seed if marker is malformed.
    }
  }
  const cookies = JSON.parse(raw) as SeedCookie[];
  const injected = await injectCookiesViaCdp(cdp, cookies);
  const info = await stat(cookieFile).catch(() => undefined);
  await writeFile(
    markerPath,
    JSON.stringify({ digest, mtimeMs: info?.mtimeMs ?? Date.now(), count: injected }, null, 2),
    "utf8"
  );
  return injected;
}

export async function ensureCliTaskSpace(options: {
  daemon: GordianDaemon;
  taskName: string;
  profileId?: string;
  isolated?: boolean;
  activate?: boolean;
}): Promise<{ taskSpace: TaskSpaceInfo; tab: TabInfo }> {
  return options.daemon.controlRequest<{ taskSpace: TaskSpaceInfo; tab: TabInfo }>(
    "POST",
    "/v1/taskspaces",
    {
      name: options.taskName,
      ...(options.profileId !== undefined ? { profileId: options.profileId } : {}),
      isolated: options.isolated ?? false,
      activate: options.activate ?? true,
      initialUrl: "about:blank"
    }
  );
}

export async function attachCliPage(options: {
  daemon: GordianDaemon;
  cdp: WebSocketCdpClient;
  taskName?: string;
  profileId?: string;
  createIfMissing?: boolean;
  isolated?: boolean;
  activate?: boolean;
}): Promise<{ page: GordianPage; taskName: string; store: CliStoreState; tabId: string }> {
  const store = await loadCliStore(options.daemon.stateDir);
  const taskName = options.taskName ?? store.activeTask ?? "default";
  let bucket = store.tasks[taskName];

  if (bucket?.activeTargetId) {
    try {
      const attached = await options.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: bucket.activeTargetId,
        flatten: true
      });
      const page = new GordianPage({
        cdp: options.cdp,
        sessionId: attached.sessionId,
        targetId: bucket.activeTargetId,
        browserContextId: bucket.browserContextId,
        label: taskName,
        permissionEngine: new PermissionPolicyEngine()
      });
      await page.init();
      if (bucket.lastRefs && bucket.lastRefs.length > 0) {
        page.restoreSnapshotRefs(bucket.lastRefs);
      }
      store.activeTask = taskName;
      await saveCliStore(options.daemon.stateDir, store);
      return {
        page,
        taskName,
        store,
        tabId: bucket.activeTabId ?? bucket.tabs[0]?.tabId ?? ""
      };
    } catch {
      // Target or TaskSpace closed; prune stale entry.
      bucket.tabs = bucket.tabs.filter((t) => t.targetId !== bucket!.activeTargetId);
      bucket.activeTargetId = bucket.tabs[0]?.targetId;
      bucket.activeTabId = bucket.tabs[0]?.tabId;
    }
  }

  if (!options.createIfMissing) {
    throw new Error(`No active CLI page for task "${taskName}". Run \`gordian open <url>\` first.`);
  }

  const created = await ensureCliTaskSpace({
    daemon: options.daemon,
    taskName,
    ...(options.profileId !== undefined ? { profileId: options.profileId } : {}),
    isolated: options.isolated ?? false,
    activate: options.activate ?? true
  });

  const { taskSpace, tab } = created;
  const attached = await options.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
    targetId: tab.targetId,
    flatten: true
  });

  bucket = {
    spaceId: taskSpace.spaceId,
    profileId: taskSpace.profileId,
    browserContextId: taskSpace.partition,
    activeTargetId: tab.targetId,
    activeTabId: tab.tabId,
    tabs: [{ tabId: tab.tabId, targetId: tab.targetId, label: tab.label, url: tab.url }]
  };
  store.tasks[taskName] = bucket;
  store.activeTask = taskName;
  await saveCliStore(options.daemon.stateDir, store);

  const page = new GordianPage({
    cdp: options.cdp,
    sessionId: attached.sessionId,
    targetId: tab.targetId,
    browserContextId: taskSpace.partition,
    label: taskName,
    permissionEngine: new PermissionPolicyEngine()
  });
  await page.init();
  return { page, taskName, store, tabId: tab.tabId };
}

export async function runCliHandoff(options: {
  daemon: GordianDaemon;
  taskName?: string;
}): Promise<number> {
  const store = await loadCliStore(options.daemon.stateDir);
  const activeTask = options.taskName ?? store.activeTask ?? "default";
  const bucket = store.tasks[activeTask];
  const spaceRef = bucket?.spaceId ?? activeTask;

  const { taskSpace } = await options.daemon.controlRequest<{ taskSpace: TaskSpaceInfo }>(
    "POST",
    `/v1/taskspaces/${encodeURIComponent(spaceRef)}/ownership`,
    { ownership: "human" }
  );

  await options.daemon.controlRequest("POST", "/v1/window/focus");

  console.log(
    JSON.stringify(
      {
        mode: "in-app-takeover",
        taskSpace,
        message: `TaskSpace "${taskSpace.name}" focused inside Gordian.app for human interaction. Cookies persist in ${taskSpace.partition}.`
      },
      null,
      2
    )
  );
  return 0;
}

export async function runCliNodeScript(options: {
  daemon: GordianDaemon;
  code?: string;
  scriptPath?: string;
}): Promise<number> {
  const runtime = new GordianRuntime({
    daemon: options.daemon,
    enableTakeoverServer: false
  });
  await runtime.start();

  const createdTasks: TaskSession[] = [];

  const taskSpace = async (nameOrOpts?: string | CreateTaskOptions): Promise<TaskSession> => {
    const opts: CreateTaskOptions =
      typeof nameOrOpts === "string"
        ? { name: nameOrOpts, activate: true }
        : { activate: true, ...nameOrOpts };
    const session = await runtime.createTask(opts);
    createdTasks.push(session);
    return session;
  };

  const prevGlobals = {
    runtime: (globalThis as Record<string, unknown>).runtime,
    taskSpace: (globalThis as Record<string, unknown>).taskSpace,
    listTasks: (globalThis as Record<string, unknown>).listTasks
  };

  Object.assign(globalThis, {
    runtime,
    taskSpace,
    listTasks: () => runtime.listTasks()
  });

  let tempFile: string | undefined;
  try {
    let targetFile = options.scriptPath ? path.resolve(options.scriptPath) : undefined;
    if (!targetFile) {
      tempFile = path.join(
        os.tmpdir(),
        `gordian-run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mjs`
      );
      await writeFile(tempFile, options.code ?? "", "utf8");
      targetFile = tempFile;
    }

    await import(`${pathToFileURL(targetFile).href}?t=${Date.now()}`);
    return 0;
  } finally {
    Object.assign(globalThis, prevGlobals);
    if (tempFile) {
      await rm(tempFile, { force: true }).catch(() => undefined);
    }
    for (const t of createdTasks) {
      await t.finish().catch(() => undefined);
    }
    const client = await options.daemon.getClient().catch(() => undefined);
    await client?.close().catch(() => undefined);
  }
}
