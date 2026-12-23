import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { WebSocketCdpClient } from "./cdp/client.js";
import { ControlApiError, type GordianDaemon } from "./daemon/daemon.js";
import type { TabInfo, TaskSpaceInfo } from "./electron/types.js";
import { PermissionPolicyEngine } from "./permissions/policy.js";
import { DialogOpenError, GordianPage, type PersistedRefEntry } from "./runtime/page.js";
import {
  dialogFromApproval,
  listTabApprovals,
  resolveApproval,
  type PageControlBridge
} from "./runtime/page-bridge.js";
import { warn } from "./runtime/timeouts.js";

const HTTP_NOT_FOUND = 404;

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
    } catch (err) {
      // The store is only a cache of live browser state; start fresh rather than fail every command.
      warn(`Ignoring unreadable ${file}`, err);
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
      activate: options.activate ?? false,
      initialUrl: "about:blank"
    }
  );
}

function bucketFromLive(taskSpace: TaskSpaceInfo, tabs: readonly TabInfo[]): CliTaskBucket | undefined {
  const active = tabs.find((t) => t.tabId === taskSpace.activeTabId) ?? tabs[0];
  if (!active) {
    return undefined;
  }
  return {
    spaceId: taskSpace.spaceId,
    profileId: taskSpace.profileId,
    browserContextId: taskSpace.partition,
    activeTargetId: active.targetId,
    activeTabId: active.tabId,
    tabs: tabs.map((t) => ({ tabId: t.tabId, targetId: t.targetId, label: t.label, url: t.url }))
  };
}

/** Tab the CLI's page commands act on for `taskName` (cached, else live), if any. */
export async function resolveCliTabId(daemon: GordianDaemon, taskName: string): Promise<string | undefined> {
  const store = await loadCliStore(daemon.stateDir);
  return store.tasks[taskName]?.activeTabId ?? (await loadLiveBucket(daemon, taskName))?.activeTabId;
}

/** The CLI store is a cache; the browser's own task spaces are the source of truth. */
async function loadLiveBucket(daemon: GordianDaemon, taskName: string): Promise<CliTaskBucket | undefined> {
  try {
    const live = await daemon.controlRequest<{ taskSpace: TaskSpaceInfo; tabs: TabInfo[] }>(
      "GET",
      `/v1/taskspaces/${encodeURIComponent(taskName)}`
    );
    return bucketFromLive(live.taskSpace, live.tabs);
  } catch (err) {
    if (err instanceof ControlApiError && err.status === HTTP_NOT_FOUND) {
      return undefined;
    }
    throw err;
  }
}

const TARGET_GONE = /no target|not found|closed|crashed/i;

async function attachBucketPage(
  daemon: GordianDaemon,
  cdp: WebSocketCdpClient,
  bucket: CliTaskBucket,
  taskName: string
): Promise<GordianPage | undefined> {
  if (!bucket.activeTargetId) {
    return undefined;
  }
  const bridge: PageControlBridge | undefined = bucket.activeTabId
    ? { tabId: bucket.activeTabId, daemon }
    : undefined;
  // A dialog opened by an earlier command blocks the renderer; report it instead of stalling.
  const [dialog] = bridge ? await listTabApprovals(bridge, "dialog") : [];
  if (dialog) {
    throw new DialogOpenError(dialogFromApproval(dialog));
  }
  let sessionId: string;
  try {
    ({ sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: bucket.activeTargetId,
      flatten: true
    }));
  } catch (err) {
    if (err instanceof Error && TARGET_GONE.test(err.message)) {
      return undefined; // The tab was closed since the last command; caller re-syncs.
    }
    throw err;
  }
  const page = new GordianPage({
    cdp,
    sessionId,
    targetId: bucket.activeTargetId,
    browserContextId: bucket.browserContextId,
    label: taskName,
    permissionEngine: new PermissionPolicyEngine(),
    ...(bridge ? { bridge } : {})
  });
  await page.init();
  return page;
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
  const cached = store.tasks[taskName];

  let page = cached ? await attachBucketPage(options.daemon, options.cdp, cached, taskName) : undefined;
  let bucket = cached;
  if (!page) {
    bucket = await loadLiveBucket(options.daemon, taskName);
    page = bucket ? await attachBucketPage(options.daemon, options.cdp, bucket, taskName) : undefined;
  }
  if (page && bucket) {
    // Refs survive only while the same tab is still active.
    if (bucket === cached && bucket.lastRefs && bucket.lastRefs.length > 0) {
      page.restoreSnapshotRefs(bucket.lastRefs);
    }
    store.tasks[taskName] = bucket;
    store.activeTask = taskName;
    await saveCliStore(options.daemon.stateDir, store);
    return { page, taskName, store, tabId: bucket.activeTabId ?? bucket.tabs[0]?.tabId ?? "" };
  }

  if (!options.createIfMissing) {
    delete store.tasks[taskName];
    await saveCliStore(options.daemon.stateDir, store);
    throw new Error(`No open page for task "${taskName}". Run \`gordian open <url> --task ${taskName}\` first.`);
  }

  const { taskSpace, tab } = await ensureCliTaskSpace({
    daemon: options.daemon,
    taskName,
    ...(options.profileId !== undefined ? { profileId: options.profileId } : {}),
    isolated: options.isolated ?? false,
    activate: options.activate ?? false
  });
  bucket = bucketFromLive(taskSpace, [tab])!;
  store.tasks[taskName] = bucket;
  store.activeTask = taskName;
  await saveCliStore(options.daemon.stateDir, store);
  const created = await attachBucketPage(options.daemon, options.cdp, bucket, taskName);
  if (!created) {
    throw new Error(`The new page for task "${taskName}" closed before it could be used.`);
  }
  return { page: created, taskName, store, tabId: tab.tabId };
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

export async function runCliDialog(
  daemon: GordianDaemon,
  taskName: string,
  accept: boolean,
  promptText?: string
): Promise<number> {
  const tabId = await resolveCliTabId(daemon, taskName);
  if (!tabId) {
    throw new Error(`No open page for task "${taskName}".`);
  }
  const bridge: PageControlBridge = { tabId, daemon };
  const [approval] = await listTabApprovals(bridge, "dialog");
  if (!approval) {
    throw new Error(`No dialog is open on the page of task "${taskName}".`);
  }
  await resolveApproval(bridge, approval.id, {
    decision: accept ? "allow" : "deny",
    ...(promptText !== undefined ? { promptText } : {})
  });
  console.log(`${accept ? "accepted" : "dismissed"} dialog: ${dialogFromApproval(approval).message}`);
  return 0;
}
