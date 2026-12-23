import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  ApprovalCenterApi,
  ApprovalDecision,
  ApprovalKind,
  ApprovalPolicy,
  ApprovalPolicyAction,
  PendingApproval,
  ResolvedApproval
} from "./contracts.js";

export const APPROVAL_KINDS: readonly ApprovalKind[] = [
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
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const HISTORY_LIMIT = 200;
const DEFAULT_HISTORY_PAGE = 50;
export const POLICY_FILE_NAME = "approval-policy.json";

/**
 * Agents must never block on an invisible prompt, so agent pages only "ask" where a human or agent
 * answer is meaningful (dialogs, uploads, sign-in). Human pages keep Chrome's interactive defaults;
 * their "ask" items are rendered by the browser UI.
 */
export function defaultApprovalPolicy(): ApprovalPolicy {
  return {
    agent: {
      download: "allow",
      permission: "deny",
      dialog: "ask",
      "file-chooser": "ask",
      "basic-auth": "ask",
      certificate: "deny",
      beforeunload: "allow",
      "external-protocol": "deny",
      // Agents get a PDF in the download folder instead of the system print panel.
      print: "allow",
      device: "deny",
      "client-certificate": "deny"
    },
    human: {
      download: "allow",
      permission: "ask",
      dialog: "ask",
      "file-chooser": "allow",
      "basic-auth": "ask",
      certificate: "deny",
      beforeunload: "allow",
      "external-protocol": "ask",
      print: "ask",
      device: "ask",
      "client-certificate": "ask"
    },
    timeoutMs: DEFAULT_TIMEOUT_MS
  };
}

/** Error carrying the HTTP status the control API should answer with. */
export class ApprovalError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "ApprovalError";
  }
}

/** Who a request belongs to; `agent` selects the agent column of the policy. */
export interface ApprovalContext {
  tabId: string | null;
  spaceId: string | null;
  profileId: string;
  agent: boolean;
}

export type ResolvedBy = ResolvedApproval["resolvedBy"];

export interface ApprovalRequest {
  kind: ApprovalKind;
  context: ApprovalContext;
  origin: string;
  title: string;
  detail: PendingApproval["detail"];
  /** Rejects a decision before it is applied (throw ApprovalError 400/410). */
  validate?: (decision: ApprovalDecision) => void;
  /** Applies the decision to Chromium. Called exactly once. */
  apply: (decision: ApprovalDecision, by: ResolvedBy) => void;
  /** Sources that cannot wait (synchronous events) treat "ask" as this action. */
  askFallback?: "allow" | "deny";
}

interface PendingEntry {
  approval: PendingApproval;
  request: ApprovalRequest;
  timer: NodeJS.Timeout | undefined;
}

type ApprovalFilter = { spaceId?: string; tabId?: string; kind?: ApprovalKind };

interface Waiter {
  filter: ApprovalFilter;
  resolve: (approval: PendingApproval) => void;
}

function matches(approval: PendingApproval, filter: ApprovalFilter): boolean {
  return (
    (filter.spaceId === undefined || approval.spaceId === filter.spaceId) &&
    (filter.tabId === undefined || approval.tabId === filter.tabId) &&
    (filter.kind === undefined || approval.kind === filter.kind)
  );
}

function parseActions(
  value: unknown,
  label: string
): Partial<Record<ApprovalKind, ApprovalPolicyAction>> {
  if (value === undefined) {
    return {};
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ApprovalError(400, `${label} must be an object of kind → action`);
  }
  const out: Partial<Record<ApprovalKind, ApprovalPolicyAction>> = {};
  for (const [kind, action] of Object.entries(value)) {
    if (!APPROVAL_KINDS.includes(kind as ApprovalKind)) {
      throw new ApprovalError(400, `Unknown approval kind in ${label}: ${kind}`);
    }
    if (!POLICY_ACTIONS.includes(action as ApprovalPolicyAction)) {
      throw new ApprovalError(400, `${label}.${kind} must be one of ${POLICY_ACTIONS.join(", ")}`);
    }
    out[kind as ApprovalKind] = action as ApprovalPolicyAction;
  }
  return out;
}

/** Deep-merges a policy patch per kind so `{agent:{dialog:"allow"}}` keeps every other entry. */
export function mergeApprovalPolicy(base: ApprovalPolicy, patch: unknown): ApprovalPolicy {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new ApprovalError(400, "Policy patch must be an object");
  }
  const raw = patch as Record<string, unknown>;
  const timeoutMs = raw.timeoutMs ?? base.timeoutMs;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new ApprovalError(400, "timeoutMs must be a non-negative number");
  }
  return {
    agent: { ...base.agent, ...parseActions(raw.agent, "agent") },
    human: { ...base.human, ...parseActions(raw.human, "human") },
    timeoutMs
  };
}

export function policyActionFor(
  policy: ApprovalPolicy,
  kind: ApprovalKind,
  context: Pick<ApprovalContext, "agent">
): ApprovalPolicyAction {
  return (context.agent ? policy.agent : policy.human)[kind];
}

/** In-memory confirmation broker; only the policy survives restarts. */
export class ApprovalCenter implements ApprovalCenterApi {
  private policy = defaultApprovalPolicy();
  private readonly pending = new Map<string, PendingEntry>();
  private readonly resolved: ResolvedApproval[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly waiters = new Set<Waiter>();
  private readonly policyPath: string;

  constructor(stateDir: string) {
    this.policyPath = path.join(stateDir, POLICY_FILE_NAME);
  }

  async init(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.policyPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(`[approvals] Cannot read ${this.policyPath}, using defaults:`, err);
      }
      return;
    }
    try {
      this.policy = mergeApprovalPolicy(defaultApprovalPolicy(), JSON.parse(text));
    } catch (err) {
      console.warn(`[approvals] Ignoring invalid ${this.policyPath}, using defaults:`, err);
    }
  }

  getPolicy(): ApprovalPolicy {
    return structuredClone(this.policy);
  }

  async setPolicy(patch: Partial<ApprovalPolicy>): Promise<ApprovalPolicy> {
    const next = mergeApprovalPolicy(this.policy, patch);
    await mkdir(path.dirname(this.policyPath), { recursive: true });
    const tmpPath = `${this.policyPath}.${process.pid}.tmp`;
    await writeFile(tmpPath, JSON.stringify(next, null, 2), "utf8");
    await rename(tmpPath, this.policyPath);
    this.policy = next;
    this.emitChange();
    return this.getPolicy();
  }

  actionFor(kind: ApprovalKind, context: Pick<ApprovalContext, "agent">): ApprovalPolicyAction {
    return policyActionFor(this.policy, kind, context);
  }

  /**
   * Applies the policy to a new request. Returns the pending approval when someone has to decide,
   * or null when the policy decided immediately (the decision is already applied).
   */
  submit(request: ApprovalRequest): PendingApproval | null {
    let action = this.actionFor(request.kind, request.context);
    if (action === "ask" && request.askFallback) {
      action = request.askFallback;
    }
    const now = new Date();
    const timeoutMs = this.policy.timeoutMs;
    const approval: PendingApproval = {
      id: `ap_${randomUUID().slice(0, 12)}`,
      kind: request.kind,
      title: request.title,
      origin: request.origin,
      tabId: request.context.tabId,
      spaceId: request.context.spaceId,
      profileId: request.context.profileId,
      detail: request.detail,
      createdAt: now.toISOString(),
      expiresAt: action === "ask" && timeoutMs > 0 ? new Date(now.getTime() + timeoutMs).toISOString() : null
    };
    if (action !== "ask") {
      try {
        this.applySafely(request, { decision: action }, "policy");
      } catch (err) {
        console.warn(`[approvals] Policy ${action} for ${request.kind} could not be applied:`, err);
      }
      this.record(approval, action, "policy");
      this.emitChange();
      return null;
    }
    const timer =
      timeoutMs > 0
        ? setTimeout(() => this.settle(approval.id, { decision: "deny" }, "timeout"), timeoutMs)
        : undefined;
    timer?.unref();
    this.pending.set(approval.id, { approval, request, timer });
    this.notifyWaiters(approval);
    this.emitChange();
    return approval;
  }

  list(filter: { spaceId?: string; tabId?: string } = {}): PendingApproval[] {
    return [...this.pending.values()]
      .map((entry) => entry.approval)
      .filter((approval) => matches(approval, filter));
  }

  history(limit = DEFAULT_HISTORY_PAGE): ResolvedApproval[] {
    return this.resolved.slice(-Math.max(0, limit)).reverse();
  }

  resolve(id: string, decision: ApprovalDecision, by: "agent" | "human"): ResolvedApproval {
    if (decision?.decision !== "allow" && decision?.decision !== "deny") {
      throw new ApprovalError(400, 'decision must be "allow" or "deny"');
    }
    return this.settle(id, decision, by);
  }

  /**
   * Records that a pending request was already answered elsewhere (an external CDP client closed
   * the dialog, the tab went away). The source is not called again.
   */
  markHandled(id: string, decision: "allow" | "deny", by: ResolvedBy): ResolvedApproval | undefined {
    const entry = this.take(id);
    if (!entry) {
      return undefined;
    }
    const resolved = this.record(entry.approval, decision, by);
    this.emitChange();
    return resolved;
  }

  /** Pending approvals for which `predicate` holds are marked handled (e.g. tab closed). */
  dropWhere(predicate: (approval: PendingApproval) => boolean, decision: "allow" | "deny" = "deny"): void {
    for (const entry of [...this.pending.values()]) {
      if (predicate(entry.approval)) {
        this.markHandled(entry.approval.id, decision, "policy");
      }
    }
  }

  /**
   * Replaces what a pending request shows, for sources whose options grow while it waits (a
   * Bluetooth scan). Keeping the id lets a decision already in flight still land. False once settled.
   */
  updateDetail(id: string, detail: PendingApproval["detail"]): boolean {
    const entry = this.pending.get(id);
    if (!entry) {
      return false;
    }
    entry.approval.detail = detail;
    this.emitChange();
    return true;
  }

  waitFor(filter: ApprovalFilter, timeoutMs: number): Promise<PendingApproval> {
    const existing = [...this.pending.values()].find((entry) => matches(entry.approval, filter));
    if (existing) {
      return Promise.resolve(existing.approval);
    }
    return new Promise<PendingApproval>((resolve, reject) => {
      const waiter: Waiter = {
        filter,
        resolve: (approval) => {
          clearTimeout(timer);
          resolve(approval);
        }
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new ApprovalError(408, `No matching approval within ${timeoutMs} ms`));
      }, Math.max(0, timeoutMs));
      this.waiters.add(waiter);
    });
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private settle(id: string, decision: ApprovalDecision, by: ResolvedBy): ResolvedApproval {
    const entry = this.pending.get(id);
    if (!entry) {
      const done = this.resolved.find((item) => item.id === id);
      if (done) {
        throw new ApprovalError(409, `Approval ${id} was already resolved (${done.decision} by ${done.resolvedBy})`);
      }
      throw new ApprovalError(404, `Approval not found: ${id}`);
    }
    if (decision.decision === "allow") {
      entry.request.validate?.(decision);
    }
    this.take(id);
    let failure: unknown;
    try {
      this.applySafely(entry.request, decision, by);
    } catch (err) {
      failure = err;
    }
    const resolved = this.record(entry.approval, decision.decision, by);
    this.emitChange();
    if (failure) {
      throw failure;
    }
    return resolved;
  }

  private take(id: string): PendingEntry | undefined {
    const entry = this.pending.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
    }
    return entry;
  }

  /** The approval is consumed even if Chromium already dropped the request; the error is reported. */
  private applySafely(request: ApprovalRequest, decision: ApprovalDecision, by: ResolvedBy): void {
    try {
      request.apply(decision, by);
    } catch (err) {
      if (err instanceof ApprovalError) {
        throw err;
      }
      throw new ApprovalError(410, `The page no longer waits for this ${request.kind}: ${String(err)}`);
    }
  }

  private record(approval: PendingApproval, decision: "allow" | "deny", by: ResolvedBy): ResolvedApproval {
    const resolved: ResolvedApproval = {
      ...approval,
      decision,
      resolvedBy: by,
      resolvedAt: new Date().toISOString()
    };
    this.resolved.push(resolved);
    if (this.resolved.length > HISTORY_LIMIT) {
      this.resolved.splice(0, this.resolved.length - HISTORY_LIMIT);
    }
    return resolved;
  }

  private notifyWaiters(approval: PendingApproval): void {
    for (const waiter of [...this.waiters]) {
      if (matches(approval, waiter.filter)) {
        this.waiters.delete(waiter);
        waiter.resolve(approval);
      }
    }
  }

  private emitChange(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (err) {
        console.warn("[approvals] change listener failed:", err);
      }
    }
  }
}
