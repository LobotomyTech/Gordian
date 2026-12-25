import { ipcMain, webContents, type IpcMainInvokeEvent } from "electron";
import { normalizeNavigationUrl } from "./browser-engine.js";
import { IMPORT_ITEMS } from "./contracts.js";
import type {
  ApprovalCenterApi,
  ApprovalKind,
  ApprovalPolicyAction,
  BackgroundControllerApi,
  BackgroundSettings,
  ApprovalPolicy,
  DownloadInfo,
  ImportReport,
  ImportRequest
} from "./contracts.js";
import type { AccessGuideApi } from "./disk-access.js";
import { ImportServiceError, type ChromeImportService } from "./import-service.js";
import { isInternalUrl, isTrustedInternalSender, type InternalHost } from "./internal-url.js";
import { DEFAULT_PROFILE_ID } from "./profile-manager.js";
import type { BrowserStateSnapshot, ProfileInfo } from "./types.js";

const HTTP_FORBIDDEN = 403;

const CHANNEL_PREFIX = "gordian-settings:";
const CHANGED_CHANNEL = `${CHANNEL_PREFIX}changed`;
const HISTORY_LIMIT = 20;
const MAX_PROFILE_NAME_LENGTH = 40;
const MAX_NAVIGATION_INPUT_LENGTH = 4096;
const ERR_ABORTED = -3;

const SETTINGS_ONLY: readonly InternalHost[] = ["settings"];
const ALL_INTERNAL: readonly InternalHost[] = ["settings", "newtab"];
const POLICY_SCOPES = ["agent", "human"] as const;
const POLICY_ACTIONS: readonly ApprovalPolicyAction[] = ["ask", "allow", "deny"];

/** Everything the settings pages need from the engine; matches `GordianBrowserEngine` after merge. */
export interface SettingsHost {
  readonly approvals: ApprovalCenterApi;
  readonly importer: Pick<ChromeImportService, "listSourceProfiles" | "importFromChrome" | "historyForSession" | "bookmarksForSession" | "listExtensions">;
  readonly background: BackgroundControllerApi;
  listDownloads(filter?: { spaceId?: string; tabId?: string }): DownloadInfo[] | Promise<DownloadInfo[]>;
  getStateSnapshot(): BrowserStateSnapshot;
  broadcastState(): void;
  createProfile(name: string, switchAfter?: boolean): Promise<ProfileInfo>;
  switchProfile(profileId: string): Promise<BrowserStateSnapshot>;
  deleteProfile(profileId: string): Promise<BrowserStateSnapshot>;
}

/** Page-facing view: no partitions, task ids, paths or URLs beyond what the user needs to decide. */
export interface SettingsState {
  activeProfileId: string;
  profiles: Array<{
    id: string;
    name: string;
    color: string;
    isActive: boolean;
    canDelete: boolean;
    extensions: Array<{ id: string; name: string }>;
  }>;
  background: BackgroundSettings;
  policy: Pick<ApprovalPolicy, "agent" | "human">;
  pending: Array<{ id: string; kind: ApprovalKind; title: string; origin: string; fromAgent: boolean; createdAt: string }>;
  history: Array<{ id: string; title: string; decision: "allow" | "deny"; resolvedBy: string; resolvedAt: string }>;
  downloads: Array<{ id: string; fileName: string; state: DownloadInfo["state"]; receivedBytes: number; totalBytes: number }>;
}

async function buildSettingsState(host: SettingsHost): Promise<SettingsState> {
  const snapshot = host.getStateSnapshot();
  const { agent, human } = host.approvals.getPolicy();
  const downloads = await host.listDownloads();
  return {
    activeProfileId: snapshot.activeProfileId,
    profiles: snapshot.profiles.map((p) => ({
      id: p.id,
      name: p.name,
      color: p.color,
      isActive: p.id === snapshot.activeProfileId,
      canDelete:
        p.id !== snapshot.activeProfileId && p.id !== DEFAULT_PROFILE_ID && snapshot.profiles.length > 1,
      extensions: host.importer.listExtensions(p.id).map(({ id, name }) => ({ id, name }))
    })),
    background: host.background.get(),
    policy: { agent, human },
    pending: host.approvals.list().map((a) => ({
      id: a.id,
      kind: a.kind,
      title: a.title,
      origin: a.origin,
      fromAgent: a.spaceId !== null,
      createdAt: a.createdAt
    })),
    history: host.approvals.history(HISTORY_LIMIT).map((r) => ({
      id: r.id,
      title: r.title,
      decision: r.decision,
      resolvedBy: r.resolvedBy,
      resolvedAt: r.resolvedAt
    })),
    downloads: downloads.map((d) => ({
      id: d.id,
      fileName: d.fileName,
      state: d.state,
      receivedBytes: d.receivedBytes,
      totalBytes: d.totalBytes
    }))
  };
}

function requireString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new Error(`Invalid ${field}.`);
  }
  return value.trim();
}

function requireOneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  const match = allowed.find((item) => item === value);
  if (!match) {
    throw new Error(`Invalid ${field}.`);
  }
  return match;
}

/** Only directories the importer itself discovered may be read; the page cannot pick a path. */
async function validateImportRequest(host: SettingsHost, raw: unknown): Promise<ImportRequest> {
  const input = (raw ?? {}) as Record<string, unknown>;
  const sources = await host.importer.listSourceProfiles();
  if (!sources.some((s) => s.dir === input.sourceDir)) {
    throw new Error("Unknown source profile.");
  }
  const items = Array.isArray(input.items)
    ? input.items.map((item) => requireOneOf(item, IMPORT_ITEMS, "import item"))
    : [];
  if (items.length === 0) {
    throw new Error("Choose at least one kind of data to import.");
  }
  const profileIds = host.getStateSnapshot().profiles.map((p) => p.id);
  const base = { sourceDir: input.sourceDir as string, items: [...new Set(items)] };
  if (typeof input.targetProfileId === "string") {
    return { ...base, targetProfileId: requireOneOf(input.targetProfileId, profileIds, "target profile") };
  }
  return { ...base, newProfileName: requireString(input.newProfileName, "profile name", MAX_PROFILE_NAME_LENGTH) };
}

function notifyInternalPages(): void {
  for (const wc of webContents.getAllWebContents()) {
    if (!wc.isDestroyed() && isInternalUrl(wc.getURL())) {
      wc.send(CHANGED_CHANNEL);
    }
  }
}

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

function handle(name: string, hosts: readonly InternalHost[], handler: Handler): void {
  ipcMain.handle(`${CHANNEL_PREFIX}${name}`, async (event, ...args: unknown[]) => {
    if (!isTrustedInternalSender(event, hosts)) {
      console.warn(`[gordian] rejected ${name} from ${event.senderFrame?.url ?? "unknown frame"}`);
      throw new Error("This page is not allowed to change browser settings.");
    }
    return handler(event, ...args);
  });
}

function navigateSender(event: IpcMainInvokeEvent, input: unknown): void {
  const target = normalizeNavigationUrl(requireString(input, "address", MAX_NAVIGATION_INPUT_LENGTH));
  event.sender.loadURL(target).catch((err: unknown) => {
    if ((err as { errno?: number } | undefined)?.errno !== ERR_ABORTED) {
      console.error("[gordian] Internal page navigation failed.");
    }
  });
}

function registerProfileHandlers(host: SettingsHost): void {
  handle("profile-create", SETTINGS_ONLY, async (_e, name) => {
    const profile = await host.createProfile(requireString(name, "profile name", MAX_PROFILE_NAME_LENGTH), false);
    return { id: profile.id, name: profile.name };
  });
  handle("profile-switch", SETTINGS_ONLY, async (_e, profileId) => {
    const ids = host.getStateSnapshot().profiles.map((p) => p.id);
    await host.switchProfile(requireOneOf(profileId, ids, "profile"));
  });
  handle("profile-delete", SETTINGS_ONLY, async (_e, profileId) => {
    const state = await buildSettingsState(host);
    const target = state.profiles.find((p) => p.id === profileId);
    if (!target?.canDelete) {
      throw new Error("This profile can't be deleted.");
    }
    await host.deleteProfile(target.id);
  });
}

function registerAutomationHandlers(host: SettingsHost): void {
  handle("background-set", SETTINGS_ONLY, async (_e, patch) => {
    const runInBackground = (patch as { runInBackground?: unknown } | null)?.runInBackground;
    if (typeof runInBackground !== "boolean") {
      throw new Error("Invalid background setting.");
    }
    return host.background.set({ runInBackground });
  });
  handle("policy-set", SETTINGS_ONLY, async (_e, scope, kind, action) => {
    const policy = host.approvals.getPolicy();
    const validScope = requireOneOf(scope, POLICY_SCOPES, "policy scope");
    const validKind = requireOneOf(kind, Object.keys(policy.agent) as ApprovalKind[], "request kind");
    const validAction = requireOneOf(action, POLICY_ACTIONS, "policy action");
    await host.approvals.setPolicy({ [validScope]: { ...policy[validScope], [validKind]: validAction } });
  });
  handle("approval-resolve", SETTINGS_ONLY, (_e, id, decision) => {
    const pendingIds = host.approvals.list().map((a) => a.id);
    const validDecision = requireOneOf(decision, ["allow", "deny"] as const, "decision");
    host.approvals.resolve(requireOneOf(id, pendingIds, "request"), { decision: validDecision }, "human");
  });
}

/** Registers the `gordian-settings:*` IPC surface. Every call re-validates the sender origin. */
export function registerSettingsIpc(host: SettingsHost, accessGuide?: AccessGuideApi): void {
  handle("get-state", SETTINGS_ONLY, () => buildSettingsState(host));
  handle("navigate", ALL_INTERNAL, (event, input) => navigateSender(event, input));
  registerProfileHandlers(host);
  registerAutomationHandlers(host);
  for (const category of ["history", "bookmarks"] as const) {
    handle(`chrome-${category}`, SETTINGS_ONLY, (event, query, offset) => {
      if (typeof query !== "string" || query.length > MAX_NAVIGATION_INPUT_LENGTH ||
          typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
        throw new Error("Invalid search.");
      }
      return category === "history"
        ? host.importer.historyForSession(event.sender.session, query, offset)
        : host.importer.bookmarksForSession(event.sender.session, query, offset);
    });
  }
  handle("import-sources", SETTINGS_ONLY, async () => {
    try {
      const sources = await host.importer.listSourceProfiles();
      return { sources, accessDenied: false };
    } catch (err) {
      // macOS privacy protection, not a missing Chrome: the page explains how to allow access.
      if (err instanceof ImportServiceError && err.status === HTTP_FORBIDDEN) {
        return { sources: [], accessDenied: true };
      }
      throw err;
    }
  });
  // Opened by the import page itself when Chrome's data is out of reach, i.e. by the person.
  handle("access-guide-open", SETTINGS_ONLY, async () =>
    accessGuide ? accessGuide.open() : { opened: false, reason: "The setup guide is not available." }
  );
  handle("import-run", SETTINGS_ONLY, async (_e, raw): Promise<ImportReport> => {
    const report = await host.importer.importFromChrome(await validateImportRequest(host, raw));
    host.broadcastState();
    notifyInternalPages();
    return report;
  });
  host.approvals.onChange(() => notifyInternalPages());
}
