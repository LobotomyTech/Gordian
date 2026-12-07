import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { WebSocketCdpClient } from "./cdp/client.js";
import { injectCookiesViaCdp } from "./context/cookie-import.js";
import type { SeedCookie } from "./context/isolation.js";
import { extractMacOsAppBundle, type AgentiumDaemon } from "./daemon/daemon.js";
import { PermissionPolicyEngine } from "./permissions/policy.js";
import { AgentiumPage, type PersistedRefEntry } from "./runtime/page.js";
import { AgentiumRuntime, type CreateTaskOptions, type TaskSession } from "./runtime/agentium.js";
import { TakeoverCoordinator, assessHumanChallenge } from "./takeover/protocol.js";
import { TakeoverServer } from "./takeover/server.js";

export interface CliTabEntry {
  targetId: string;
  url?: string;
}

export interface CliTaskBucket {
  browserContextId: string;
  activeTargetId?: string | undefined;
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

function legacyTabPath(stateDir: string): string {
  return path.join(stateDir, "cli-tab.json");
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
      // Ignore malformed store file and recreate cleanly.
    }
  }

  // Migrate legacy single-tab state if present.
  const legacy = legacyTabPath(stateDir);
  if (existsSync(legacy)) {
    try {
      const old = JSON.parse(await readFile(legacy, "utf8")) as {
        browserContextId: string;
        targetId: string;
        url?: string;
      };
      if (old.browserContextId && old.targetId) {
        const entry: CliTabEntry = { targetId: old.targetId };
        if (old.url !== undefined) entry.url = old.url;
        return {
          activeTask: "default",
          tasks: {
            default: {
              browserContextId: old.browserContextId,
              activeTargetId: old.targetId,
              tabs: [entry]
            }
          }
        };
      }
    } catch {
      // Ignore invalid legacy tab file.
    }
  }

  return { activeTask: "default", tasks: {} };
}

export async function saveCliStore(stateDir: string, store: CliStoreState): Promise<void> {
  await mkdir(stateDir, { recursive: true });
  await writeFile(storeFilePath(stateDir), JSON.stringify(store, null, 2), "utf8");

  const activeBucket = store.tasks[store.activeTask];
  if (activeBucket?.activeTargetId) {
    const activeTab = activeBucket.tabs.find((t) => t.targetId === activeBucket.activeTargetId);
    await writeFile(
      legacyTabPath(stateDir),
      JSON.stringify(
        {
          browserContextId: activeBucket.browserContextId,
          targetId: activeBucket.activeTargetId,
          url: activeTab?.url
        },
        null,
        2
      ),
      "utf8"
    );
  }
}

export async function clearCliStore(stateDir: string): Promise<void> {
  await rm(storeFilePath(stateDir), { force: true });
  await rm(legacyTabPath(stateDir), { force: true });
}

export async function seedProfileCookiesIntoContext(
  daemon: AgentiumDaemon,
  cdp: WebSocketCdpClient,
  browserContextId: string
): Promise<number> {
  const userDataDir = daemon.currentState?.userDataDir;
  if (!userDataDir) {
    return 0;
  }
  const cookieFile = path.join(userDataDir, "agentium-cookies.json");
  if (!existsSync(cookieFile)) {
    return 0;
  }
  const cookies = JSON.parse(await readFile(cookieFile, "utf8")) as SeedCookie[];
  return injectCookiesViaCdp(cdp, cookies, { browserContextId });
}

export async function attachCliPage(options: {
  daemon: AgentiumDaemon;
  cdp: WebSocketCdpClient;
  taskName?: string;
  createIfMissing?: boolean;
  isolated?: boolean;
}): Promise<{ page: AgentiumPage; taskName: string; store: CliStoreState }> {
  const store = await loadCliStore(options.daemon.stateDir);
  const taskName = options.taskName ?? store.activeTask ?? "default";
  let bucket = store.tasks[taskName];

  if (bucket?.activeTargetId) {
    try {
      const attached = await options.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: bucket.activeTargetId,
        flatten: true
      });
      const page = new AgentiumPage({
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
      return { page, taskName, store };
    } catch {
      // Target or context died (e.g., daemon restarted); prune dead targetId.
      bucket.tabs = bucket.tabs.filter((t) => t.targetId !== bucket!.activeTargetId);
      bucket.activeTargetId = bucket.tabs[0]?.targetId;
    }
  }

  if (!options.createIfMissing) {
    throw new Error(`No active CLI page for task "${taskName}". Run \`agentium open <url>\` first.`);
  }

  let browserContextId = bucket?.browserContextId;
  if (!bucket || !browserContextId || !(await isContextValid(options.cdp, browserContextId))) {
    const ctx = await options.cdp.send<{ browserContextId: string }>(
      "Target.createBrowserContext",
      { disposeOnDetach: false }
    );
    browserContextId = ctx.browserContextId;
    if (!options.isolated) {
      await seedProfileCookiesIntoContext(options.daemon, options.cdp, browserContextId);
    }
    bucket = { browserContextId, tabs: [] };
    store.tasks[taskName] = bucket;
  }

  const target = await options.cdp.send<{ targetId: string }>("Target.createTarget", {
    url: "about:blank",
    browserContextId,
    background: true
  });
  const attached = await options.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true
  });

  bucket.tabs.push({ targetId: target.targetId });
  bucket.activeTargetId = target.targetId;
  store.activeTask = taskName;
  await saveCliStore(options.daemon.stateDir, store);

  const page = new AgentiumPage({
    cdp: options.cdp,
    sessionId: attached.sessionId,
    targetId: target.targetId,
    browserContextId,
    label: taskName,
    permissionEngine: new PermissionPolicyEngine()
  });
  await page.init();
  return { page, taskName, store };
}

async function isContextValid(cdp: WebSocketCdpClient, browserContextId: string): Promise<boolean> {
  if (browserContextId === "default") {
    return true;
  }
  try {
    const res = await cdp.send<{ browserContextIds?: string[] }>("Target.getBrowserContexts");
    return (res.browserContextIds ?? []).includes(browserContextId);
  } catch {
    return false;
  }
}

export async function runCliHandoff(options: {
  daemon: AgentiumDaemon;
  cdp: WebSocketCdpClient;
  taskName?: string;
  headful: boolean;
  wait: boolean;
  port: number;
  host: string;
  ttlSeconds: number;
}): Promise<number> {
  if (options.headful) {
    const currentStore = await loadCliStore(options.daemon.stateDir);
    const activeTaskName = options.taskName ?? currentStore.activeTask ?? "default";
    const activeTab = currentStore.tasks[activeTaskName]?.tabs.find(
      (t) => t.targetId === currentStore.tasks[activeTaskName]?.activeTargetId
    );
    await options.cdp.close().catch(() => undefined);
    await options.daemon.setHeadless(false);
    await clearCliStore(options.daemon.stateDir);
    const freshCdp = await options.daemon.getClient();
    const { page } = await attachCliPage({
      daemon: options.daemon,
      cdp: freshCdp,
      taskName: activeTaskName,
      createIfMissing: true
    });
    if (activeTab?.url && activeTab.url !== "about:blank") {
      await page.goto(activeTab.url);
    }
    // Explicit foreground takeover requested via `handoff --headful`.
    await freshCdp.send("Target.activateTarget", { targetId: page.targetId }).catch(() => undefined);
    if (process.platform === "darwin" && options.daemon.currentState?.executablePath) {
      const bundle = extractMacOsAppBundle(options.daemon.currentState.executablePath);
      if (bundle) {
        await promisify(execFile)("open", ["-a", bundle]).catch(() => undefined);
      }
    }
    console.log(
      JSON.stringify(
        {
          mode: "headful",
          task: activeTaskName,
          url: await page.url(),
          message: "Switched daemon to headful Chrome window. Complete 2FA/CAPTCHA in Chrome, then run `agentium daemon headless` when done."
        },
        null,
        2
      )
    );
    await freshCdp.close();
    return 0;
  }

  const { page, taskName } = await attachCliPage({
    daemon: options.daemon,
    cdp: options.cdp,
    ...(options.taskName !== undefined ? { taskName: options.taskName } : {}),
    createIfMissing: false
  });

  const [url, title, snap] = await Promise.all([page.url(), page.title(), page.snapshot()]);
  const detected = assessHumanChallenge({
    url,
    title,
    textExcerpt: snap.formatText()
  });

  const assessment = detected.requiresTakeover
    ? detected
    : {
        requiresTakeover: true,
        gateType: "manual_login" as const,
        matchedSignals: ["cli_handoff"],
        reason: "Manual human takeover requested via CLI."
      };

  const coordinator = new TakeoverCoordinator();
  const server = new TakeoverServer({
    coordinator,
    getCdpClient: async () => options.cdp,
    host: options.host,
    port: options.port
  });
  const baseUrl = await server.start();
  const ticket = coordinator.suspendForTakeover({
    taskId: taskName,
    browserContextId: page.browserContextId,
    targetId: page.targetId,
    assessment,
    remoteBaseUrl: baseUrl,
    ttlSeconds: options.ttlSeconds
  });

  console.log(JSON.stringify({ ...ticket, url }, null, 2));

  if (!options.wait) {
    console.error("Note: pass `--wait` to keep the live takeover server open until resolved.");
    await server.stop();
    return 0;
  }

  console.error(`Takeover console ready: ${ticket.takeoverEndpoint}`);
  try {
    const resolved = await coordinator.waitForResolution(ticket.ticketId);
    console.log(JSON.stringify({ resolved }, null, 2));
    return resolved.status === "resumed" ? 0 : 1;
  } finally {
    await server.stop();
  }
}

export async function runCliNodeScript(options: {
  daemon: AgentiumDaemon;
  code?: string;
  scriptPath?: string;
}): Promise<number> {
  const runtime = new AgentiumRuntime({
    daemon: options.daemon,
    enableTakeoverServer: false
  });
  await runtime.start();

  const createdTasks: TaskSession[] = [];
  const hasProfileTemplate = runtime.registry.get("profile") !== undefined;

  const taskSpace = async (nameOrOpts?: string | CreateTaskOptions): Promise<TaskSession> => {
    const opts: CreateTaskOptions =
      typeof nameOrOpts === "string"
        ? {
            name: nameOrOpts,
            ...(hasProfileTemplate ? { templateId: "profile" } : {})
          }
        : {
            ...(hasProfileTemplate && nameOrOpts?.templateId === undefined
              ? { templateId: "profile" }
              : {}),
            ...nameOrOpts
          };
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
        `agentium-run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mjs`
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
