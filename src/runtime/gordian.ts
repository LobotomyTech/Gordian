import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { WebSocketCdpClient } from "../cdp/client.js";
import { injectCookiesViaCdp } from "../context/cookie-import.js";
import {
  ContextIsolationManager,
  ProfileTemplateRegistry,
  type SeedCookie,
  type TaskContextLease
} from "../context/isolation.js";
import { GordianDaemon, type GordianDaemonOptions } from "../daemon/daemon.js";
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
      permissionEngine: this.permissions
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
    await this.daemon
      .controlRequest("POST", `/v1/taskspaces/${encodeURIComponent(this.spaceId)}/ownership`, {
        ownership: "human"
      })
      .catch(() => undefined);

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
    await this.daemon
      .controlRequest("POST", `/v1/taskspaces/${encodeURIComponent(this.spaceId)}/ownership`, {
        ownership: "agent"
      })
      .catch(() => undefined);
    return ticket;
  }

  async waitForTakeover(ticketId: string, timeoutMs?: number): Promise<TakeoverTicket> {
    const ticket = await this.takeover.waitForResolution(ticketId, timeoutMs);
    if (ticket.status === "resumed") {
      await this.daemon
        .controlRequest("POST", `/v1/taskspaces/${encodeURIComponent(this.spaceId)}/ownership`, {
          ownership: "agent"
        })
        .catch(() => undefined);
    }
    return ticket;
  }

  async finish(options: { keep?: boolean } = {}): Promise<void> {
    this.pageMap.clear();
    this.tabIdByLabel.clear();
    if (!options.keep) {
      await this.daemon
        .controlRequest("DELETE", `/v1/taskspaces/${encodeURIComponent(this.spaceId)}`)
        .catch(() => undefined);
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
    const state = await this.daemon.start();
    const cdp = await this.daemon.getClient();
    await cdp.send("Target.setDiscoverTargets", { discover: true }).catch(() => undefined);
    if (!this.isolation) {
      this.isolation = new ContextIsolationManager(cdp, this.registry);
    }
    if (!this.registry.get("profile") && existsSync(path.join(state.userDataDir, "gordian-cookies.json"))) {
      await this.registerImportedProfileTemplate(state.userDataDir, "profile");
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

  async registerImportedProfileTemplate(
    profileDir: string,
    templateId: string
  ): Promise<number> {
    const cookieFile = path.join(profileDir, "gordian-cookies.json");
    if (!existsSync(cookieFile)) {
      return 0;
    }
    const cookies = JSON.parse(await readFile(cookieFile, "utf8")) as SeedCookie[];
    this.registry.register({
      id: templateId,
      version: 1,
      createdAt: new Date().toISOString(),
      cookies
    });
    return cookies.length;
  }

  async createTask(options: CreateTaskOptions = {}): Promise<TaskSession> {
    await this.start();
    const cdp = await this.daemon.getClient();
    const isolation = this.isolation!;

    const taskId = options.taskId ?? `task_${randomUUID().slice(0, 8)}`;
    const name = options.name ?? taskId;
    const downloadDir =
      options.downloadDir ?? path.join(this.daemon.stateDir, "downloads", taskId);

    const created = await this.daemon.controlRequest<{
      taskSpace: TaskSpaceInfo;
      tab: TabInfo;
    }>("POST", "/v1/taskspaces", {
      name,
      ...(options.profileId !== undefined ? { profileId: options.profileId } : {}),
      isolated: options.isolated ?? false,
      activate: options.activate ?? false,
      initialUrl: "about:blank"
    });

    const lease: TaskContextLease = {
      taskId,
      browserContextId: created.taskSpace.partition,
      downloadDir,
      createdAt: created.taskSpace.createdAt,
      status: "active",
      ...(options.templateId !== undefined ? { templateId: options.templateId } : {})
    };

    const permissionEngine = new PermissionPolicyEngine(
      options.permissionMatrix ?? this.defaultPermissions
    );

    const sessionParams: ConstructorParameters<typeof TaskSession>[0] = {
      taskId,
      spaceId: created.taskSpace.spaceId,
      name: created.taskSpace.name,
      profileId: created.taskSpace.profileId,
      lease,
      daemon: this.daemon,
      cdp,
      isolation,
      permissions: permissionEngine,
      takeover: this.takeover,
      remoteBaseUrl: this.remoteTakeoverBaseUrl
    };
    if (options.stealth !== undefined) {
      sessionParams.stealth = options.stealth;
    }

    const session = new TaskSession(sessionParams);
    const initialPage = await session.attachExistingTab(created.tab);

    if (options.templateId) {
      const template = this.registry.get(options.templateId);
      if (template && template.cookies.length > 0) {
        await session.injectCookies(initialPage, template.cookies);
      }
    }

    this.tasks.set(taskId, session);
    return session;
  }

  getTask(taskId: string): TaskSession | undefined {
    return this.tasks.get(taskId);
  }

  listTasks(): TaskSession[] {
    return [...this.tasks.values()];
  }

  async close(): Promise<void> {
    if (this.takeoverServer) {
      await this.takeoverServer.stop().catch(() => undefined);
      this.takeoverServer = undefined;
    }
    for (const task of [...this.tasks.values()]) {
      await task.finish().catch(() => undefined);
    }
    this.tasks.clear();
    this.isolation = undefined;
    this.extensionsInitialized = false;
    await this.daemon.stop();
  }
}
