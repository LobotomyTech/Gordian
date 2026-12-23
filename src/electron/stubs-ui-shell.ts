/**
 * TEMPORARY (ui-shell worktree only — delete at merge together with its call in main.ts).
 * Minimal stand-ins for `engine.approvals` (approvals workstream) and `engine.background`
 * (mcp-background workstream) so the shell compiles and its e2e tests run before those land.
 * Notification permission requests become pending approvals so the bubble can be exercised.
 */
import { randomUUID } from "node:crypto";
import type { Session } from "electron";
import type { GordianBrowserEngine } from "./browser-engine.js";
import type {
  ApprovalCenterApi,
  ApprovalDecision,
  ApprovalPolicy,
  BackgroundControllerApi,
  BackgroundSettings,
  PendingApproval,
  ResolvedApproval
} from "./contracts.js";
import type { BrowserStateSnapshot } from "./types.js";

declare module "./browser-engine.js" {
  interface GordianBrowserEngine {
    approvals: ApprovalCenterApi;
    background: BackgroundControllerApi;
  }
}

const STUB_PERMISSION = "notifications";
const AUTO_ALLOWED_PERMISSIONS = new Set(["clipboard-read", "clipboard-sanitized-write", "fullscreen"]);

class StubApprovalCenter implements ApprovalCenterApi {
  private readonly pending = new Map<string, { approval: PendingApproval; settle: (allow: boolean) => void }>();
  private readonly resolved: ResolvedApproval[] = [];
  private readonly listeners = new Set<() => void>();

  add(approval: Omit<PendingApproval, "id" | "createdAt" | "expiresAt">, settle: (allow: boolean) => void): void {
    const full: PendingApproval = {
      ...approval,
      id: `apr_${randomUUID().slice(0, 8)}`,
      createdAt: new Date().toISOString(),
      expiresAt: null
    };
    this.pending.set(full.id, { approval: full, settle });
    this.emit();
  }

  list(filter?: { spaceId?: string; tabId?: string }): PendingApproval[] {
    return [...this.pending.values()]
      .map((entry) => entry.approval)
      .filter((a) => (filter?.spaceId === undefined || a.spaceId === filter.spaceId) &&
        (filter?.tabId === undefined || a.tabId === filter.tabId));
  }

  history(limit = 50): ResolvedApproval[] {
    return this.resolved.slice(-limit);
  }

  resolve(id: string, decision: ApprovalDecision, by: "agent" | "human"): ResolvedApproval {
    const entry = this.pending.get(id);
    if (!entry) {
      throw new Error(`Approval not found: ${id}`);
    }
    this.pending.delete(id);
    entry.settle(decision.decision === "allow");
    const record: ResolvedApproval = {
      ...entry.approval,
      decision: decision.decision,
      resolvedBy: by,
      resolvedAt: new Date().toISOString()
    };
    this.resolved.push(record);
    this.emit();
    return record;
  }

  async waitFor(): Promise<PendingApproval> {
    throw new Error("waitFor is not available in the ui-shell stub");
  }

  getPolicy(): ApprovalPolicy {
    throw new Error("getPolicy is not available in the ui-shell stub");
  }

  async setPolicy(): Promise<ApprovalPolicy> {
    throw new Error("setPolicy is not available in the ui-shell stub");
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

class StubBackground implements BackgroundControllerApi {
  private settings: BackgroundSettings = { runInBackground: false };

  get(): BackgroundSettings {
    return { ...this.settings };
  }

  async set(patch: Partial<BackgroundSettings>): Promise<BackgroundSettings> {
    this.settings = { ...this.settings, ...patch };
    return this.get();
  }
}

export function installUiShellStubs(engine: GordianBrowserEngine): void {
  const approvals = new StubApprovalCenter();
  engine.approvals = approvals;
  engine.background = new StubBackground();

  const baseSnapshot = engine.getStateSnapshot.bind(engine);
  engine.getStateSnapshot = (): BrowserStateSnapshot =>
    ({ ...baseSnapshot(), pendingApprovals: approvals.list() }) as BrowserStateSnapshot;
  approvals.onChange(() => engine.broadcastState());

  const stubbedSessions = new WeakSet<Session>();
  const baseCreateTab = engine.createTab.bind(engine);
  engine.createTab = async (params) => {
    const tab = await baseCreateTab(params);
    const ses = engine.getTabSession(tab.tabId);
    if (ses && !stubbedSessions.has(ses)) {
      stubbedSessions.add(ses);
      ses.setPermissionRequestHandler((wc, permission, callback, details) => {
        if (permission !== STUB_PERMISSION) {
          callback(AUTO_ALLOWED_PERMISSIONS.has(permission));
          return;
        }
        const owner = engine.listTabs().find((t) => t.url === wc.getURL());
        const origin = new URL(details.requestingUrl).origin;
        approvals.add(
          {
            kind: "permission",
            title: "Show notifications",
            origin,
            tabId: owner?.tabId ?? null,
            spaceId: owner?.spaceId ?? null,
            profileId: owner?.profileId ?? "default",
            detail: { permission }
          },
          callback
        );
      });
    }
    return tab;
  };
}
