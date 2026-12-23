/**
 * TEMPORARY in-memory stand-ins for engine members owned by other workstreams (approvals,
 * chrome-import, mcp-background). Deleted at merge; `main.ts` then passes the engine directly to
 * `registerSettingsIpc`. Set GORDIAN_UI_PAGES_DEMO=1 to seed realistic sample data for screenshots.
 */
import type { GordianBrowserEngine } from "./browser-engine.js";
import type {
  ApprovalCenterApi,
  ApprovalKind,
  ApprovalPolicy,
  ApprovalPolicyAction,
  BackgroundSettings,
  ChromeImporterApi,
  ChromeSourceProfile,
  DownloadInfo,
  PendingApproval,
  ResolvedApproval
} from "./contracts.js";
import type { SettingsHost } from "./settings-ipc.js";

const KINDS: ApprovalKind[] = [
  "download",
  "permission",
  "dialog",
  "file-chooser",
  "basic-auth",
  "certificate",
  "beforeunload",
  "external-protocol"
];
const DEMO = process.env.GORDIAN_UI_PAGES_DEMO === "1";

function uniformPolicy(action: ApprovalPolicyAction): Record<ApprovalKind, ApprovalPolicyAction> {
  return Object.fromEntries(KINDS.map((k) => [k, action])) as Record<ApprovalKind, ApprovalPolicyAction>;
}

function createFakeApprovals(): ApprovalCenterApi {
  const now = new Date().toISOString();
  const pending: PendingApproval[] = DEMO
    ? [{ id: "demo-1", kind: "download", title: "Allow file download: Client_47.0.16.0.zip", origin: "https://downloads.example.com", tabId: null, spaceId: "demo", profileId: "default", detail: {}, createdAt: now, expiresAt: null }]
    : [];
  const history: ResolvedApproval[] = DEMO
    ? [{ id: "demo-0", kind: "permission", title: "Allow notifications on news.example.com", origin: "https://news.example.com", tabId: null, spaceId: null, profileId: "default", detail: {}, createdAt: now, expiresAt: null, decision: "deny", resolvedBy: "human", resolvedAt: now }]
    : [];
  let policy: ApprovalPolicy = { agent: uniformPolicy("ask"), human: uniformPolicy("ask"), timeoutMs: 0 };
  const listeners = new Set<() => void>();
  const emit = (): void => listeners.forEach((l) => l());
  return {
    list: () => [...pending],
    history: (limit = 50) => history.slice(0, limit),
    resolve(id, decision, by) {
      const index = pending.findIndex((p) => p.id === id);
      if (index === -1) {
        throw new Error(`Approval not found: ${id}`);
      }
      const [item] = pending.splice(index, 1);
      const resolved: ResolvedApproval = { ...item!, decision: decision.decision, resolvedBy: by, resolvedAt: new Date().toISOString() };
      history.unshift(resolved);
      emit();
      return resolved;
    },
    waitFor: () => Promise.reject(new Error("Not available in the UI stub.")),
    getPolicy: () => policy,
    async setPolicy(patch) {
      policy = { ...policy, ...patch };
      emit();
      return policy;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
}

function createFakeImporter(engine: GordianBrowserEngine): ChromeImporterApi {
  const sources: ChromeSourceProfile[] = DEMO
    ? [
        { dir: "/demo/Chrome/Default", directoryName: "Default", displayName: "Person 1", browser: "chrome" },
        { dir: "/demo/Chrome/Profile 8", directoryName: "Profile 8", displayName: "Siyu", browser: "chrome" }
      ]
    : [];
  return {
    listSourceProfiles: async () => sources,
    async importFromChrome(request) {
      const target = request.targetProfileId ?? (await engine.createProfile(request.newProfileName ?? "Imported", false)).id;
      return { targetProfileId: target, cookies: { imported: 0, skipped: 0, domains: 0 }, warnings: ["Import isn't available in this build yet."] };
    },
    listSavedLogins: async () => [],
    fillSavedLogin: async () => ({ filled: false })
  };
}

export function installUiPagesStubs(engine: GordianBrowserEngine): SettingsHost {
  let background: BackgroundSettings = { runInBackground: true };
  const downloads: DownloadInfo[] = DEMO
    ? [{ id: "dl-1", url: "https://downloads.example.com/report.pdf", fileName: "Quarterly report.pdf", savePath: "", state: "completed", receivedBytes: 1_450_000, totalBytes: 1_450_000, tabId: null, spaceId: null, profileId: "default", startedAt: new Date().toISOString(), endedAt: null }]
    : [];
  const approvals = createFakeApprovals();
  const importer = createFakeImporter(engine);
  return {
    approvals,
    importer,
    background: {
      get: () => background,
      async set(patch) {
        background = { ...background, ...patch };
        return background;
      }
    },
    listDownloads: () => downloads,
    getStateSnapshot: () => engine.getStateSnapshot(),
    broadcastState: () => engine.broadcastState(),
    createProfile: (name, switchAfter) => engine.createProfile(name, switchAfter),
    switchProfile: (id) => engine.switchProfile(id),
    deleteProfile: (id) => engine.deleteProfile(id)
  };
}
