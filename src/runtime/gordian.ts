import { randomUUID } from "node:crypto";
import path from "node:path";
import type { WebSocketCdpClient } from "../cdp/client.js";
import { injectCookiesViaCdp } from "../context/cookie-import.js";
import {
  ContextIsolationManager,
  ProfileTemplateRegistry,
  type SeedCookie,
  type TaskContextLease
} from "../context/isolation.js";
import { ControlApiError, GordianDaemon, type GordianDaemonOptions } from "../daemon/daemon.js";
import type { TabInfo, TaskSpaceInfo } from "../electron/types.js";
import {
  ExtensionManager,
  type ExtensionLoadReport,
  type LoadedExtension
} from "../extensions/manager.js";
import {
  PermissionPolicyEngine,
  type PermissionMatrixConfig
} from "../permissions/policy.js";
import type { StealthProfile } from "../stealth/cdp-stealth.js";
import {
  TakeoverCoordinator,
  assessHumanChallenge,
  type ChallengeAssessment,
  type TakeoverTicket
} from "../takeover/protocol.js";
import { TakeoverServer } from "../takeover/server.js";
import { GordianPage } from "./page.js";
import { warn } from "./timeouts.js";

const HTTP_NOT_FOUND = 404;
const POPUP_TIMEOUT_MS = 15_000;
const POPUP_POLL_MS = 100;

function isNotFound(err: unknown): boolean {
  return err instanceof ControlApiError && err.status === HTTP_NOT_FOUND;
}

export interface FinishTaskOptions {
  /** `true` keeps the whole space open; a label list closes every other page but keeps the space. */
  keep?: boolean | readonly string[];
}

export interface CreateTaskOptions {
  taskId?: string;
  name?: string;
  profileId?: string;
  isolated?: boolean;
  activate?: boolean;
  templateId?: string;
  downloadDir?: string;
  proxyServer?: string;
  permissionMatrix?: PermissionMatrixConfig;
  stealth?: StealthProfile | false;
  /** Attach to an existing space with the same name (and all its pages) instead of failing. */
  reuse?: boolean;
}

export interface GordianRuntimeOptions {
  daemon?: GordianDaemon | GordianDaemonOptions;
  registry?: ProfileTemplateRegistry;
  defaultPermissions?: PermissionMatrixConfig;
  remoteTakeoverBaseUrl?: string;
  /** Start an embedded HTTP/WebSocket live takeover server on `start()`. */
  enableTakeoverServer?: boolean;
  takeoverServerPort?: number;
  takeoverServerHost?: string;
  /** Unpacked extension directories to load via CDP `Extensions.loadUnpacked` on start. */
  extensions?: readonly string[];
  /** Scan `<userDataDir>/Default/Extensions` and mount compatible unpacked extensions on start. */
  loadProfileExtensions?: boolean;
}

export class TaskSession {
  readonly taskId: string;
  readonly spaceId: string;
  readonly name: string;
  readonly profileId: string;
  readonly lease: TaskContextLease;

  private readonly daemon: GordianDaemon;
  private readonly cdp: WebSocketCdpClient;
  private readonly isolation: ContextIsolationManager;
  private readonly permissions: PermissionPolicyEngine;
  private readonly takeover: TakeoverCoordinator;
  private readonly remoteBaseUrl: string;
  private readonly stealth: StealthProfile | false | undefined;
  private readonly pageMap = new Map<string, GordianPage>();
  private readonly tabIdByLabel = new Map<string, string>();
  private pageSeq = 0;
  private finished = false;

  constructor(params: {
    taskId: string;
    spaceId: string;
    name: string;
    profileId: string;
    lease: TaskContextLease;
    daemon: GordianDaemon;
    cdp: WebSocketCdpClient;
    isolation: ContextIsolationManager;
    permissions: PermissionPolicyEngine;
    takeover: TakeoverCoordinator;
    remoteBaseUrl: string;
    stealth?: StealthProfile | false;
  }) {
    this.taskId = params.taskId;
    this.spaceId = params.spaceId;
    this.name = params.name;
    this.profileId = params.profileId;
    this.lease = params.lease;
    this.daemon = params.daemon;
    this.cdp = params.cdp;
    this.isolation = params.isolation;
    this.permissions = params.permissions;
    this.takeover = params.takeover;
    this.remoteBaseUrl = params.remoteBaseUrl;
    this.stealth = params.stealth;
  }

  get browserContextId(): string {
    return this.lease.browserContextId;
  }

  get isFinished(): boolean {
    return this.finished;
  }

  labels(): string[] {
    return [...this.pageMap.keys()];
  }

  async attachExistingTab(tab: TabInfo): Promise<GordianPage> {
    const attached = await this.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: tab.targetId,
      flatten: true
    });

    const label = tab.label || `p${++this.pageSeq}`;
    const pageOpts: ConstructorParameters<typeof GordianPage>[0] = {
      cdp: this.cdp,
      sessionId: attached.sessionId,
      targetId: tab.targetId,
      browserContextId: this.lease.browserContextId,
      label,
      permissionEngine: this.permissions,
      bridge: { tabId: tab.tabId, daemon: this.daemon }
    };
    if (this.lease.downloadDir !== undefined) {
      pageOpts.downloadDir = this.lease.downloadDir;
    }
    if (this.stealth !== undefined) {
      pageOpts.stealth = this.stealth;
    }

    const page = new GordianPage(pageOpts);
    await page.init();
    this.pageMap.set(label, page);
    this.tabIdByLabel.set(label, tab.tabId);
    return page;
  }

  async newPage(initialUrl?: string): Promise<GordianPage> {
    const { tab } = await this.daemon.controlRequest<{ tab: TabInfo }>("POST", "/v1/tabs", {
      spaceId: this.spaceId,
      url: "about:blank",
      activate: false
    });

    const page = await this.attachExistingTab(tab);

    if (initialUrl) {
      await page.goto(initialUrl);
    }

    return page;
  }

  page(label: string): GordianPage | undefined {
    return this.pageMap.get(label);
  }

  /**
   * Re-reads this space's tabs: attaches tabs opened by the page itself (target=_blank,
   * window.open) under their browser labels and drops pages whose tab is gone.
   */
  async syncPages(): Promise<GordianPage[]> {
    const { tabs } = await this.daemon.controlRequest<{ tabs: TabInfo[] }>(
      "GET",
      `/v1/tabs?spaceId=${encodeURIComponent(this.spaceId)}`
    );
    const live = new Set(tabs.map((t) => t.label));
    for (const label of [...this.pageMap.keys()]) {
      if (!live.has(label)) {
        this.pageMap.delete(label);
        this.tabIdByLabel.delete(label);
      }
    }
    for (const tab of tabs) {
      if (!this.pageMap.has(tab.label)) {
        await this.attachExistingTab(tab);
      }
    }
    return this.pages();
  }

  /** Runs `trigger` (optional) and resolves with the first tab that appears in this space after it. */
  async waitForPopup(trigger?: () => Promise<unknown>, timeoutMs = POPUP_TIMEOUT_MS): Promise<GordianPage> {
    const listTabs = async (): Promise<TabInfo[]> =>
      (await this.daemon.controlRequest<{ tabs: TabInfo[] }>("GET", `/v1/tabs?spaceId=${encodeURIComponent(this.spaceId)}`)).tabs;
    const known = new Set((await listTabs()).map((t) => t.tabId));
    if (trigger) await trigger();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const fresh = (await listTabs()).find((t) => !known.has(t.tabId));
      if (fresh) {
        return this.pageMap.get(fresh.label) ?? (await this.attachExistingTab(fresh));
      }
      await new Promise((r) => setTimeout(r, POPUP_POLL_MS));
    }
    throw new Error(`No new page opened in "${this.name}" within ${timeoutMs}ms.`);
  }

  pages(): GordianPage[] {
    return [...this.pageMap.values()];
  }

  getTabId(label: string): string | undefined {
    return this.tabIdByLabel.get(label);
  }

  async injectCookies(page: GordianPage, cookies: readonly SeedCookie[]): Promise<number> {
    return injectCookiesViaCdp(this.cdp, cookies, { sessionId: page.sessionId });
  }

  async inspectChallenge(page: GordianPage): Promise<ChallengeAssessment> {
    const [url, title, snapshot, indicators] = await Promise.all([
      page.url(),
      page.title(),
      page.snapshot(),
      page.evaluate(() => {
        const found: string[] = [];
        const checks: Array<[string, string]> = [
          [".cf-turnstile, input[name='cf-turnstile-response']", "cf-turnstile"],
          [".g-recaptcha, textarea[name='g-recaptcha-response'], iframe[src*='recaptcha']", "g-recaptcha-response"],
          [".h-captcha, iframe[src*='hcaptcha']", "hcaptcha"],
          ["iframe[src*='arkoselabs'], #arkose", "arkose"],
          ["input[autocomplete='one-time-code']", "one-time code"]
        ];
        for (const [selector, tag] of checks) {
          if (document.querySelector(selector)) {
            found.push(tag);
          }
        }
        return found;
      })
    ]);

    return assessHumanChallenge({
      url,
      title,
      textExcerpt: snapshot.formatText(),
      indicators
    });
  }

  async handOff(page: GordianPage, assessment?: ChallengeAssessment): Promise<TakeoverTicket> {
    const resolvedAssessment = assessment ?? (await this.inspectChallenge(page));
    const effectiveAssessment: ChallengeAssessment = resolvedAssessment.requiresTakeover
      ? resolvedAssessment
      : {
          requiresTakeover: true,
          gateType: "manual_login",
          matchedSignals: ["explicit_handoff"],
          reason: "Explicit human takeover requested."
        };

    // Bring this TaskSpace directly into human control inside Gordian.app.
    await this.setOwnership("human");

    return this.takeover.suspendForTakeover({
      taskId: this.taskId,
      browserContextId: this.lease.browserContextId,
      targetId: page.targetId,
      assessment: effectiveAssessment,
      remoteBaseUrl: this.remoteBaseUrl
    });
  }

  async resume(ticketId: string, note?: string): Promise<TakeoverTicket> {
    const ticket = this.takeover.resumeTicket(ticketId, note);
    await this.setOwnership("agent");
    return ticket;
  }

  async waitForTakeover(ticketId: string, timeoutMs?: number): Promise<TakeoverTicket> {
    const ticket = await this.takeover.waitForResolution(ticketId, timeoutMs);
    if (ticket.status === "resumed") {
      await this.setOwnership("agent");
    }
    return ticket;
  }

  async setOwnership(ownership: "agent" | "human"): Promise<TaskSpaceInfo> {
    const res = await this.daemon.controlRequest<{ taskSpace: TaskSpaceInfo }>(
      "POST",
      `/v1/taskspaces/${encodeURIComponent(this.spaceId)}/ownership`,
      { ownership }
    );
    return res.taskSpace;
  }

  /**
   * Closes the space (or, with `keep: [labels]`, every page not listed). Idempotent; a space the
   * human already closed counts as finished, every other failure is thrown.
   */
  async finish(options: FinishTaskOptions = {}): Promise<void> {
    if (this.finished || options.keep === true) {
      return;
    }
    if (Array.isArray(options.keep)) {
      await this.closePagesExcept(options.keep);
      return;
    }
    try {
      await this.daemon.controlRequest("DELETE", `/v1/taskspaces/${encodeURIComponent(this.spaceId)}`);
    } catch (err) {
      if (!isNotFound(err)) {
        throw new Error(`Could not close task space "${this.name}": ${(err as Error).message}`);
      }
    }
    this.finished = true;
    this.pageMap.clear();
    this.tabIdByLabel.clear();
  }

  private async closePagesExcept(keep: readonly string[]): Promise<void> {
    for (const [label, tabId] of [...this.tabIdByLabel]) {
      if (keep.includes(label)) {
        continue;
      }
      try {
        await this.daemon.controlRequest("DELETE", `/v1/tabs/${encodeURIComponent(tabId)}`);
      } catch (err) {
        if (!isNotFound(err)) {
          throw new Error(`Could not close page ${label} of "${this.name}": ${(err as Error).message}`);
        }
      }
      this.pageMap.delete(label);
      this.tabIdByLabel.delete(label);
    }
  }
}

/**
 * Top-level Gordian SDK entry point driving the Electron built-in Chromium desktop browser
 * with TaskSpace isolation, persistent `persist:<profile>` partitions, Permission Matrix,
 * Accessibility Snapshots, and direct in-app Human Takeover.
 */
export class GordianRuntime {
  readonly daemon: GordianDaemon;
  readonly registry: ProfileTemplateRegistry;
  readonly takeover: TakeoverCoordinator;
  readonly extensions: ExtensionManager;

  private readonly defaultPermissions: PermissionMatrixConfig | undefined;
  private remoteTakeoverBaseUrl: string;
  private readonly enableTakeoverServer: boolean;
  private readonly takeoverServerPort: number;
  private readonly takeoverServerHost: string;
  private readonly configuredExtensions: readonly string[];
  private isolation: ContextIsolationManager | undefined;
  private takeoverServer: TakeoverServer | undefined;
  private extensionReport: ExtensionLoadReport = { loaded: [], failed: [] };
  private extensionsInitialized = false;
  private readonly tasks = new Map<string, TaskSession>();

  constructor(options: GordianRuntimeOptions = {}) {
    this.daemon =
      options.daemon instanceof GordianDaemon
        ? options.daemon
        : new GordianDaemon(options.daemon);
    this.registry = options.registry ?? new ProfileTemplateRegistry();
    this.takeover = new TakeoverCoordinator();
    this.extensions = new ExtensionManager();
    this.defaultPermissions = options.defaultPermissions;
    this.remoteTakeoverBaseUrl =
      options.remoteTakeoverBaseUrl ?? "http://127.0.0.1:43110";
    this.enableTakeoverServer = options.enableTakeoverServer ?? false;
    this.takeoverServerPort = options.takeoverServerPort ?? 43110;
    this.takeoverServerHost = options.takeoverServerHost ?? "127.0.0.1";
    this.configuredExtensions = options.extensions ?? [];
  }

  async start(): Promise<void> {
    await this.daemon.start();
    const cdp = await this.daemon.getClient();
    await cdp.send("Target.setDiscoverTargets", { discover: true }).catch((err: unknown) => {
      // Only popup tracking depends on discovery; page control keeps working without it.
      warn("Target discovery unavailable", err);
    });
    if (!this.isolation) {
      this.isolation = new ContextIsolationManager(cdp, this.registry);
    }
    if (this.enableTakeoverServer && !this.takeoverServer) {
      this.takeoverServer = new TakeoverServer({
        coordinator: this.takeover,
        getCdpClient: () => this.daemon.getClient(),
        host: this.takeoverServerHost,
        port: this.takeoverServerPort
      });
      this.remoteTakeoverBaseUrl = await this.takeoverServer.start();
    }
    if (!this.extensionsInitialized && this.configuredExtensions.length > 0) {
      this.extensionsInitialized = true;
      this.extensionReport = await this.extensions.loadMany(cdp, this.configuredExtensions);
    }
  }

  getTakeoverServer(): TakeoverServer | undefined {
    return this.takeoverServer;
  }

  async loadExtension(extensionPath: string): Promise<LoadedExtension> {
    await this.start();
    const cdp = await this.daemon.getClient();
    return this.extensions.loadUnpacked(cdp, extensionPath);
  }

  async uninstallExtension(extensionId: string): Promise<void> {
    await this.start();
    const cdp = await this.daemon.getClient();
    await this.extensions.uninstall(cdp, extensionId);
  }

  getExtensionReport(): ExtensionLoadReport {
    return this.extensionReport;
  }

  async createTask(options: CreateTaskOptions = {}): Promise<TaskSession> {
    await this.start();
    if (options.name) {
      const existing = await this.findTaskSpace(options.name);
      if (existing) {
        if (!options.reuse) {
          throw new Error(
            `Task space "${options.name}" already exists; pass reuse: true to attach to it.`
          );
        }
        return this.attachTask(existing.taskSpace.spaceId, options);
      }
    }

    const created = await this.daemon.controlRequest<{
      taskSpace: TaskSpaceInfo;
      tab: TabInfo;
    }>("POST", "/v1/taskspaces", {
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.profileId !== undefined ? { profileId: options.profileId } : {}),
      isolated: options.isolated ?? false,
      activate: options.activate ?? false,
      initialUrl: "about:blank"
    });

    const session = await this.buildSession(created.taskSpace, options);
    await session.attachExistingTab(created.tab);
    return session;
  }

  /**
   * Re-attaches to a live space by name or id, rebuilding every page under the label the
   * browser assigned it (p1, p2, ...), so a later process continues where an earlier one stopped.
   */
  async attachTask(
    nameOrId: string,
    options: Omit<CreateTaskOptions, "name" | "reuse" | "isolated" | "profileId"> = {}
  ): Promise<TaskSession> {
    await this.start();
    const found = await this.findTaskSpace(nameOrId);
    if (!found) {
      throw new Error(`Task space not found: ${nameOrId}`);
    }
    const live = [...this.tasks.values()].find(
      (t) => t.spaceId === found.taskSpace.spaceId && !t.isFinished
    );
    if (live) {
      return live;
    }
    const session = await this.buildSession(found.taskSpace, options);
    for (const tab of found.tabs) {
      try {
        await session.attachExistingTab(tab);
      } catch (err) {
        warn(`Skipping page ${tab.label} of "${found.taskSpace.name}" (could not attach)`, err);
      }
    }
    if (options.activate) {
      await this.daemon.controlRequest(
        "POST",
        `/v1/taskspaces/${encodeURIComponent(found.taskSpace.spaceId)}/activate`
      );
    }
    return session;
  }

  async findTaskSpace(
    nameOrId: string
  ): Promise<{ taskSpace: TaskSpaceInfo; tabs: TabInfo[] } | undefined> {
    try {
      return await this.daemon.controlRequest<{ taskSpace: TaskSpaceInfo; tabs: TabInfo[] }>(
        "GET",
        `/v1/taskspaces/${encodeURIComponent(nameOrId)}`
      );
    } catch (err) {
      if (isNotFound(err)) {
        return undefined;
      }
      throw err;
    }
  }

  async listTaskSpaces(): Promise<TaskSpaceInfo[]> {
    const res = await this.daemon.controlRequest<{ taskSpaces: TaskSpaceInfo[] }>(
      "GET",
      "/v1/taskspaces"
    );
    return res.taskSpaces;
  }

  private async buildSession(
    taskSpace: TaskSpaceInfo,
    options: Pick<CreateTaskOptions, "taskId" | "downloadDir" | "templateId" | "permissionMatrix" | "stealth">
  ): Promise<TaskSession> {
    const cdp = await this.daemon.getClient();
    const taskId = options.taskId ?? `task_${randomUUID().slice(0, 8)}`;
    const lease: TaskContextLease = {
      taskId,
      browserContextId: taskSpace.partition,
      downloadDir: options.downloadDir ?? path.join(this.daemon.stateDir, "downloads", taskId),
      createdAt: taskSpace.createdAt,
      status: "active",
      ...(options.templateId !== undefined ? { templateId: options.templateId } : {})
    };

    const sessionParams: ConstructorParameters<typeof TaskSession>[0] = {
      taskId,
      spaceId: taskSpace.spaceId,
      name: taskSpace.name,
      profileId: taskSpace.profileId,
      lease,
      daemon: this.daemon,
      cdp,
      isolation: this.isolation!,
      permissions: new PermissionPolicyEngine(options.permissionMatrix ?? this.defaultPermissions),
      takeover: this.takeover,
      remoteBaseUrl: this.remoteTakeoverBaseUrl
    };
    if (options.stealth !== undefined) {
      sessionParams.stealth = options.stealth;
    }

    const session = new TaskSession(sessionParams);
    this.tasks.set(taskId, session);
    return session;
  }

  getTask(taskId: string): TaskSession | undefined {
    return this.tasks.get(taskId);
  }

  listTasks(): TaskSession[] {
    return [...this.tasks.values()];
  }

  /** Closes this process's connection but leaves the app and every task space running. */
  async disconnect(): Promise<void> {
    await this.stopTakeoverServer();
    this.tasks.clear();
    this.isolation = undefined;
    await this.daemon.disconnect();
  }

  /** Finishes every unfinished task, stops the app, then reports all failures together. */
  async close(): Promise<void> {
    const failures: unknown[] = [];
    await this.stopTakeoverServer().catch((err: unknown) => failures.push(err));
    for (const task of [...this.tasks.values()]) {
      await task.finish().catch((err: unknown) => failures.push(err));
    }
    this.tasks.clear();
    this.isolation = undefined;
    this.extensionsInitialized = false;
    await this.daemon.stop().catch((err: unknown) => failures.push(err));
    if (failures.length > 0) {
      const detail = failures.map((f) => (f instanceof Error ? f.message : String(f))).join("; ");
      throw new AggregateError(failures, `GordianRuntime.close failed: ${detail}`);
    }
  }

  private async stopTakeoverServer(): Promise<void> {
    const server = this.takeoverServer;
    this.takeoverServer = undefined;
    await server?.stop();
  }
}
