import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BrowserWindow,
  WebContentsView,
  app,
  desktopCapturer,
  nativeTheme,
  session,
  webContents,
  type Session,
  type WebContents
} from "electron";
import { ApprovalBroker } from "./approval-sources.js";
import { ApprovalCenter, type ApprovalContext } from "./approvals.js";
import type { DownloadInfo } from "./contracts.js";
import type { ApprovalLookup } from "./downloads.js";
import { BackgroundController } from "./background.js";
import {
  ProfileManager,
  buildCleanChromeUserAgent,
  getProfilePartition
} from "./profile-manager.js";
import { ChromeImportService } from "./import-service.js";
import { guardInternalNavigation, installInternalPages } from "./internal-pages.js";
import { NEWTAB_URL, blocksInternalNavigation, toDisplayUrl } from "./internal-url.js";
import { ShellOverlay } from "./shell-overlay.js";
import type {
  BrowserStateSnapshot,
  CreateTabParams,
  CreateTaskSpaceParams,
  ProfileInfo,
  TabInfo,
  TaskOwnership,
  TaskSpaceInfo
} from "./types.js";

/** Must match `--tabstrip-height` + `--toolbar-height` in renderer/shell.css. */
const TAB_STRIP_HEIGHT = 40;
const TOOLBAR_HEIGHT = 45;
const TOP_CHROME_HEIGHT = TAB_STRIP_HEIGHT + TOOLBAR_HEIGHT;
/** Traffic lights sit vertically centred in the tab strip, as in Chrome. */
const TRAFFIC_LIGHT_POSITION = { x: 14, y: 14 };
/** Tab strip colours, so the frame never flashes a different shade before the shell paints. */
const FRAME_COLOR_LIGHT = "#dee1e6";
const FRAME_COLOR_DARK = "#202124";
const NEWTAB_SCHEME_URL = NEWTAB_URL;
const TAB_PRELOAD_FILE = "tab-preload.cjs";

interface InternalTab {
  tabId: string;
  label: string;
  targetId: string;
  profileId: string;
  spaceId: string | null;
  partition: string;
  view: WebContentsView;
  url: string;
  title: string;
  favicon: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  createdAt: string;
}

interface InternalTaskSpace {
  spaceId: string;
  name: string;
  profileId: string;
  partition: string;
  isolated: boolean;
  ownership: TaskOwnership;
  activeTabId: string | null;
  pageSeq: number;
  createdAt: string;
}

export interface BrowserEngineOptions {
  stateDir: string;
  cdpPort: number;
  webSocketDebuggerUrl: string;
  controlUrl: string;
  headless?: boolean;
  /** Launched by the CLI/daemon/MCP: show the window without activating the app. */
  launchInactive?: boolean;
  rendererDir: string;
  preloadPath: string;
}

export function normalizeNavigationUrl(rawInput: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed === NEWTAB_SCHEME_URL) {
    return NEWTAB_SCHEME_URL;
  }
  if (/^(https?|file|data|about|chrome|devtools|gordian):/i.test(trimmed)) {
    return trimmed;
  }
  if (/^localhost(:\d+)?(\/|$)/i.test(trimmed) || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/|$)/.test(trimmed)) {
    return `http://${trimmed}`;
  }
  if (!/\s/.test(trimmed) && trimmed.includes(".")) {
    return `https://${trimmed}`;
  }
  return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`;
}

export class GordianBrowserEngine {
  readonly profiles: ProfileManager;
  readonly approvals: ApprovalCenter;
  private readonly approvalBroker: ApprovalBroker;
  readonly importer: ChromeImportService;
  readonly background: BackgroundController;
  private readonly options: BrowserEngineOptions;
  private window: BrowserWindow | undefined;
  private overlay: ShellOverlay | undefined;
  private readonly tabs = new Map<string, InternalTab>();
  private readonly taskSpaces = new Map<string, InternalTaskSpace>();
  private readonly profileActiveTab = new Map<string, string>();
  private readonly configuredPartitions = new Set<string>();
  private activeSpaceId: string | null = null;
  private activeTabId: string | null = null;
  private spaceSeq = 0;
  private humanTabSeq = 0;
  private controlUrl: string;
  private readonly tabPreloadPath: string;

  constructor(options: BrowserEngineOptions) {
    this.options = options;
    this.controlUrl = options.controlUrl;
    this.profiles = new ProfileManager(options.stateDir);
    this.approvals = new ApprovalCenter(options.stateDir);
    this.approvalBroker = new ApprovalBroker(
      this.approvals,
      { contextFor: (lookup) => this.approvalContext(lookup) },
      options.stateDir,
      {
        webContentsFromFrame: (frame) => webContents.fromFrame(frame),
        getScreenSources: () => desktopCapturer.getSources({ types: ["screen"] })
      }
    );
    this.approvalBroker.devices.attachApp(app);
    this.approvals.onChange(() => this.broadcastState());
    this.background = new BackgroundController(options.stateDir);
    // Background mode changes who answers prompts on plain tabs, so the file picker hook must follow.
    this.background.onChange(() => this.approvalBroker.refreshInterception());
    this.importer = new ChromeImportService({
      stateDir: options.stateDir,
      profiles: this.profiles,
      openSession: (partition) => this.configureSession(partition),
      isSessionOpen: (partition) => this.configuredPartitions.has(partition),
      getTab: (tabId) => {
        const tab = this.tabs.get(tabId);
        return tab ? { webContents: tab.view.webContents, profileId: tab.profileId } : undefined;
      },
      onProfilesChanged: () => this.broadcastState()
    });
    this.tabPreloadPath = path.join(path.dirname(options.preloadPath), TAB_PRELOAD_FILE);
  }

  setControlUrl(url: string): void {
    this.controlUrl = url;
    this.broadcastState();
  }

  getWindow(): BrowserWindow | undefined {
    return this.window;
  }

  getOverlay(): ShellOverlay | undefined {
    return this.overlay;
  }

  /** Session a tab browses in (profile or isolated task partition). */
  getTabSession(tabId: string): Session | undefined {
    const tab = this.tabs.get(tabId);
    return tab ? session.fromPartition(tab.partition) : undefined;
  }

  async init(): Promise<void> {
    await this.profiles.init();
    await this.approvals.init();
    await this.background.load();

    const showWindow = !this.options.headless;
    // Agent-started launches must never take focus from whatever the person is doing.
    const showInactive = showWindow && this.options.launchInactive === true;
    this.window = new BrowserWindow({
      width: 1380,
      height: 880,
      minWidth: 880,
      minHeight: 560,
      show: showWindow && !showInactive,
      title: "Gordian",
      backgroundColor: currentFrameColor(),
      titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
      ...(process.platform === "darwin"
        ? { trafficLightPosition: TRAFFIC_LIGHT_POSITION }
        : {}),
      webPreferences: {
        preload: this.options.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false
      }
    });

    if (showInactive) {
      this.window.showInactive();
    }
    this.background.attachWindow(this.window);
    const window = this.window;
    this.overlay = new ShellOverlay(window, this.options.rendererDir, this.options.preloadPath, () => {
      const active = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
      active?.view.webContents.focus();
    });
    const syncFrameColor = () => {
      if (!window.isDestroyed()) {
        window.setBackgroundColor(currentFrameColor());
      }
    };
    nativeTheme.on("updated", syncFrameColor);
    this.window.on("resize", () => this.layoutActiveViews());
    this.window.on("closed", () => {
      nativeTheme.off("updated", syncFrameColor);
      this.window = undefined;
      this.overlay = undefined;
    });

    const shellHtml = path.join(this.options.rendererDir, "index.html");
    await Promise.all([this.window.loadFile(shellHtml), this.overlay.load()]);

    // Ensure the default profile starts with one clean initial tab.
    await this.createTab({
      url: NEWTAB_SCHEME_URL,
      profileId: this.profiles.getActiveProfileId(),
      spaceId: null,
      activate: true
    });

    this.broadcastState();
  }

  getStateSnapshot(): BrowserStateSnapshot {
    const activeProfileId = this.profiles.getActiveProfileId();
    const allTabs = [...this.tabs.values()].map((tab) => this.serializeTab(tab));
    const visibleTabs = this.activeSpaceId
      ? allTabs.filter((t) => t.spaceId === this.activeSpaceId)
      : allTabs.filter((t) => t.spaceId === null && t.profileId === activeProfileId);

    const taskSpaces = [...this.taskSpaces.values()].map((space) =>
      this.serializeTaskSpace(space)
    );

    return {
      appVersion: app.getVersion(),
      chromiumVersion: process.versions.chrome,
      electronVersion: process.versions.electron,
      controlUrl: this.controlUrl,
      cdpPort: this.options.cdpPort,
      webSocketDebuggerUrl: this.options.webSocketDebuggerUrl,
      activeProfileId,
      activeSpaceId: this.activeSpaceId,
      activeTabId: this.activeTabId,
      // The sidebar was replaced by the tab strip; the field stays for API compatibility.
      sidebarOpen: false,
      profiles: this.profiles.list(),
      taskSpaces,
      visibleTabs,
      allTabs,
      pendingApprovals: this.approvals.list()
    };
  }

  broadcastState(): void {
    this.background.setAgentWorkActive(this.taskSpaces.size > 0);
    if (!this.window || this.window.isDestroyed()) {
      return;
    }
    this.window.webContents.send("gordian:state", this.getStateSnapshot());
  }

  focusWindow(): void {
    if (!this.window || this.window.isDestroyed()) {
      return;
    }
    if (this.window.isMinimized()) {
      this.window.restore();
    }
    this.window.show();
    this.window.focus();
  }

  focusAddressBar(): void {
    if (!this.window || this.window.isDestroyed()) {
      return;
    }
    this.window.webContents.focus();
    this.window.webContents.send("gordian:focus-address-bar");
  }

  async createProfile(name: string, switchAfter = true): Promise<ProfileInfo> {
    const profile = await this.profiles.ensureProfile(name, name);
    this.configureSession(profile.partition);
    if (switchAfter) {
      await this.switchProfile(profile.id);
    } else {
      this.broadcastState();
    }
    return profile;
  }

  async switchProfile(profileId: string): Promise<BrowserStateSnapshot> {
    const profile = await this.profiles.setActiveProfile(profileId);
    this.configureSession(profile.partition);
    this.activeSpaceId = null;

    const existingTabId = this.profileActiveTab.get(profile.id);
    const existingTab = existingTabId ? this.tabs.get(existingTabId) : undefined;
    if (existingTab && existingTab.spaceId === null && existingTab.profileId === profile.id) {
      this.activateTabInternal(existingTab.tabId);
    } else {
      const profileTabs = [...this.tabs.values()].filter(
        (t) => t.spaceId === null && t.profileId === profile.id
      );
      if (profileTabs.length > 0) {
        this.activateTabInternal(profileTabs[0]!.tabId);
      } else {
        await this.createTab({
          url: NEWTAB_SCHEME_URL,
          profileId: profile.id,
          spaceId: null,
          activate: true
        });
      }
    }

    this.broadcastState();
    return this.getStateSnapshot();
  }

  async deleteProfile(profileId: string): Promise<BrowserStateSnapshot> {
    // Close all human tabs and task spaces bound to this profile before deletion.
    for (const space of [...this.taskSpaces.values()]) {
      if (space.profileId === profileId) {
        await this.closeTaskSpace(space.spaceId);
      }
    }
    for (const tab of [...this.tabs.values()]) {
      if (tab.profileId === profileId) {
        this.destroyTab(tab.tabId);
      }
    }
    await this.profiles.deleteProfile(profileId);
    return this.switchProfile(this.profiles.getActiveProfileId());
  }

  findTaskSpace(idOrName: string): TaskSpaceInfo | undefined {
    const direct = this.taskSpaces.get(idOrName);
    if (direct) {
      return this.serializeTaskSpace(direct);
    }
    for (const space of this.taskSpaces.values()) {
      if (space.name === idOrName) {
        return this.serializeTaskSpace(space);
      }
    }
    return undefined;
  }

  async createOrGetTaskSpace(
    params: CreateTaskSpaceParams = {}
  ): Promise<{ taskSpace: TaskSpaceInfo; tab: TabInfo }> {
    const desiredName = params.name?.trim();
    if (desiredName) {
      for (const existing of this.taskSpaces.values()) {
        if (existing.name === desiredName) {
          let activeTab = existing.activeTabId ? this.tabs.get(existing.activeTabId) : undefined;
          if (!activeTab) {
            const existingTabs = this.getTabsForSpace(existing.spaceId);
            activeTab = existingTabs[0];
          }
          if (!activeTab) {
            const created = await this.createTab({
              url: params.initialUrl ?? "about:blank",
              profileId: existing.profileId,
              spaceId: existing.spaceId,
              activate: params.activate ?? false
            });
            return { taskSpace: this.serializeTaskSpace(existing), tab: created };
          }
          if (params.initialUrl) {
            await this.navigateTab(activeTab.tabId, params.initialUrl);
          }
          if (params.activate) {
            this.selectTaskSpace(existing.spaceId);
          }
          return {
            taskSpace: this.serializeTaskSpace(existing),
            tab: this.serializeTab(activeTab)
          };
        }
      }
    }

    const profileId = params.profileId
      ? (await this.profiles.ensureProfile(params.profileId)).id
      : this.profiles.getActiveProfileId();

    this.spaceSeq += 1;
    const spaceId = `ts_${this.spaceSeq}`;
    const name = desiredName || `task-${this.spaceSeq}`;
    const isolated = params.isolated ?? false;
    const partition = isolated
      ? `gordian-isolated-${spaceId}-${randomUUID().slice(0, 8)}`
      : getProfilePartition(profileId);

    this.configureSession(partition);

    const space: InternalTaskSpace = {
      spaceId,
      name,
      profileId,
      partition,
      isolated,
      ownership: "agent",
      activeTabId: null,
      pageSeq: 0,
      createdAt: new Date().toISOString()
    };
    this.taskSpaces.set(spaceId, space);

    const tab = await this.createTab({
      url: params.initialUrl ?? "about:blank",
      profileId,
      spaceId,
      activate: params.activate ?? false
    });

    this.broadcastState();
    return { taskSpace: this.serializeTaskSpace(space), tab };
  }

  selectTaskSpace(idOrName: string | null): BrowserStateSnapshot {
    if (idOrName === null) {
      this.activeSpaceId = null;
      const activeProfileId = this.profiles.getActiveProfileId();
      const tabId =
        this.profileActiveTab.get(activeProfileId) ??
        [...this.tabs.values()].find(
          (t) => t.spaceId === null && t.profileId === activeProfileId
        )?.tabId ??
        null;
      if (tabId) {
        this.activateTabInternal(tabId);
      } else {
        this.activeTabId = null;
        this.layoutActiveViews();
      }
      this.broadcastState();
      return this.getStateSnapshot();
    }

    const space = this.resolveTaskSpaceInternal(idOrName);
    if (!space) {
      throw new Error(`TaskSpace not found: ${idOrName}`);
    }
    this.activeSpaceId = space.spaceId;
    const targetTabId =
      space.activeTabId ?? this.getTabsForSpace(space.spaceId)[0]?.tabId ?? null;
    if (targetTabId) {
      this.activateTabInternal(targetTabId);
    } else {
      this.activeTabId = null;
      this.layoutActiveViews();
    }
    this.broadcastState();
    return this.getStateSnapshot();
  }

  setTaskOwnership(idOrName: string, ownership: TaskOwnership): TaskSpaceInfo {
    const space = this.resolveTaskSpaceInternal(idOrName);
    if (!space) {
      throw new Error(`TaskSpace not found: ${idOrName}`);
    }
    space.ownership = ownership;
    this.approvalBroker.refreshInterception();
    if (ownership === "human") {
      this.selectTaskSpace(space.spaceId);
      this.focusWindow();
    } else {
      this.broadcastState();
    }
    return this.serializeTaskSpace(space);
  }

  async closeTaskSpace(idOrName: string): Promise<void> {
    const space = this.resolveTaskSpaceInternal(idOrName);
    if (!space) {
      throw new Error(`TaskSpace not found: ${idOrName}`);
    }
    const spaceTabs = this.getTabsForSpace(space.spaceId);
    for (const tab of spaceTabs) {
      this.destroyTab(tab.tabId);
    }
    this.taskSpaces.delete(space.spaceId);

    if (this.activeSpaceId === space.spaceId) {
      this.selectTaskSpace(null);
    } else {
      this.broadcastState();
    }
  }

  async createTab(params: CreateTabParams = {}): Promise<TabInfo> {
    if (!this.window || this.window.isDestroyed()) {
      throw new Error("Browser window is not initialized.");
    }

    const space = params.spaceId ? this.resolveTaskSpaceInternal(params.spaceId) : undefined;
    if (params.spaceId && !space) {
      throw new Error(`TaskSpace not found: ${params.spaceId}`);
    }

    const profileId = space
      ? space.profileId
      : params.profileId
        ? (await this.profiles.ensureProfile(params.profileId)).id
        : this.profiles.getActiveProfileId();

    const partition = space ? space.partition : getProfilePartition(profileId);
    this.configureSession(partition);

    const tabId = `tab_${randomUUID().slice(0, 8)}`;
    let label: string;
    if (space) {
      space.pageSeq += 1;
      label = `p${space.pageSeq}`;
    } else {
      this.humanTabSeq += 1;
      label = `t${this.humanTabSeq}`;
    }

    const view = new WebContentsView({
      webPreferences: {
        partition,
        preload: this.tabPreloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: true,
        // Agent tabs must keep timers, rAF and painting running while hidden, minimised or occluded.
        backgroundThrottling: false
      }
    });
    // Use standard Chromium page canvas (#ffffff) so sites without explicit body background (e.g. HN) render cleanly;
    // Gordian's dark newtab.html sets its own #111214 canvas.
    view.setBackgroundColor("#ffffff");

    const wc = view.webContents;
    const cleanUa = buildCleanChromeUserAgent(wc.getUserAgent());
    wc.setUserAgent(cleanUa);

    // Attach to contentView with viewport bounds so CDP works even on background TaskSpace tabs.
    this.window.contentView.addChildView(view);
    view.setBounds(this.computeViewportBounds());

    const rawUrl = params.url ?? (space ? "about:blank" : NEWTAB_SCHEME_URL);
    const displayUrl = normalizeNavigationUrl(rawUrl);

    const internalTab: InternalTab = {
      tabId,
      label,
      targetId: "",
      profileId,
      spaceId: space ? space.spaceId : null,
      partition,
      view,
      url: displayUrl,
      title: displayUrl === NEWTAB_SCHEME_URL ? "New Tab" : displayUrl,
      favicon: "",
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      createdAt: new Date().toISOString()
    };

    this.tabs.set(tabId, internalTab);
    this.wireWebContentsEvents(internalTab);
    this.approvalBroker.attachTab(tabId, wc);

    // Discover the exact Chromium CDP targetId via webContents.debugger, then immediately detach.
    internalTab.targetId = await this.discoverCdpTargetId(view);

    const shouldActivate =
      params.activate ?? (space ? this.activeSpaceId === space.spaceId : true);

    if (space) {
      if (!space.activeTabId || shouldActivate) {
        space.activeTabId = tabId;
      }
    } else if (shouldActivate) {
      this.profileActiveTab.set(profileId, tabId);
    }

    if (shouldActivate) {
      this.activeSpaceId = space ? space.spaceId : null;
      this.activateTabInternal(tabId);
    } else {
      // Keep the previously active tab on top of z-order so background TaskSpace tabs never steal visual focus.
      this.layoutActiveViews();
    }

    await this.loadTabUrl(internalTab, displayUrl);
    this.broadcastState();
    return this.serializeTab(internalTab);
  }

  activateTab(tabId: string): BrowserStateSnapshot {
    const tab = this.tabs.get(tabId);
    if (!tab) {
      throw new Error(`Tab not found: ${tabId}`);
    }
    if (tab.spaceId) {
      this.activeSpaceId = tab.spaceId;
      const space = this.taskSpaces.get(tab.spaceId);
      if (space) {
        space.activeTabId = tab.tabId;
      }
    } else {
      this.activeSpaceId = null;
      if (tab.profileId !== this.profiles.getActiveProfileId()) {
        void this.profiles.setActiveProfile(tab.profileId);
      }
      this.profileActiveTab.set(tab.profileId, tab.tabId);
    }
    this.activateTabInternal(tab.tabId);
    this.broadcastState();
    return this.getStateSnapshot();
  }

  cycleActiveTab(delta: 1 | -1): void {
    const state = this.getStateSnapshot();
    const list = state.visibleTabs;
    if (list.length < 2 || !this.activeTabId) {
      return;
    }
    const idx = list.findIndex((t) => t.tabId === this.activeTabId);
    if (idx === -1) {
      return;
    }
    const nextIdx = (idx + delta + list.length) % list.length;
    this.activateTab(list[nextIdx]!.tabId);
  }

  async closeTab(tabId: string): Promise<BrowserStateSnapshot> {
    const tab = this.tabs.get(tabId);
    if (!tab) {
      throw new Error(`Tab not found: ${tabId}`);
    }
    const wasActive = this.activeTabId === tabId;
    this.destroyTab(tabId);
    if (this.reselectAfterRemoval(tab, wasActive)) {
      await this.createTab({
        url: NEWTAB_SCHEME_URL,
        profileId: tab.profileId,
        spaceId: null,
        activate: wasActive
      });
    }
    this.broadcastState();
    return this.getStateSnapshot();
  }

  /**
   * Picks the next visible tab after `tab` was removed.
   * Returns true when the tab was its profile's last human tab and a fresh New Tab is needed.
   */
  private reselectAfterRemoval(tab: InternalTab, wasActive: boolean): boolean {
    const ownerSpaceId = tab.spaceId;
    const ownerProfileId = tab.profileId;
    if (ownerSpaceId) {
      const space = this.taskSpaces.get(ownerSpaceId);
      const remaining = this.getTabsForSpace(ownerSpaceId);
      if (space) {
        space.activeTabId = remaining[remaining.length - 1]?.tabId ?? null;
      }
      if (wasActive) {
        if (remaining.length > 0) {
          this.activateTabInternal(remaining[remaining.length - 1]!.tabId);
        } else {
          // Group and human tabs share one strip, so fall back to the person's own tabs.
          this.selectTaskSpace(null);
        }
      }
      return false;
    }
    const remaining = [...this.tabs.values()].filter(
      (t) => t.spaceId === null && t.profileId === ownerProfileId
    );
    if (remaining.length === 0) {
      if (wasActive) {
        this.activeTabId = null;
      }
      return true;
    }
    if (wasActive) {
      const next = remaining[remaining.length - 1]!;
      this.profileActiveTab.set(ownerProfileId, next.tabId);
      this.activateTabInternal(next.tabId);
    }
    return false;
  }

  /**
   * A tab can die outside closeTab (raw CDP `Target.closeTarget`, renderer teardown). Drop its record
   * so later layout or close calls never touch a destroyed view. No replacement New Tab is opened here:
   * this also runs while the window is shutting down.
   */
  private handleTabDestroyed(tab: InternalTab): void {
    if (this.tabs.get(tab.tabId) !== tab) {
      return;
    }
    const wasActive = this.activeTabId === tab.tabId;
    this.destroyTab(tab.tabId);
    this.reselectAfterRemoval(tab, wasActive);
    this.broadcastState();
  }

  async navigateTab(tabId: string, rawInput: string): Promise<TabInfo> {
    const tab = this.tabs.get(tabId);
    if (!tab) {
      throw new Error(`Tab not found: ${tabId}`);
    }
    const normalized = normalizeNavigationUrl(rawInput);
    await this.loadTabUrl(tab, normalized);
    this.broadcastState();
    return this.serializeTab(tab);
  }

  goBack(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (tab && tab.view.webContents.navigationHistory.canGoBack()) {
      tab.view.webContents.navigationHistory.goBack();
    }
  }

  goForward(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (tab && tab.view.webContents.navigationHistory.canGoForward()) {
      tab.view.webContents.navigationHistory.goForward();
    }
  }

  reloadTab(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) {
      return;
    }
    if (tab.isLoading) {
      tab.view.webContents.stop();
    } else {
      tab.view.webContents.reload();
    }
  }

  openActiveDevTools(): void {
    if (!this.activeTabId) {
      return;
    }
    const tab = this.tabs.get(this.activeTabId);
    tab?.view.webContents.openDevTools({ mode: "detach" });
  }

  getTabInfo(tabId: string): TabInfo | undefined {
    const tab = this.tabs.get(tabId);
    return tab ? this.serializeTab(tab) : undefined;
  }

  listTabs(filter?: { spaceId?: string; profileId?: string }): TabInfo[] {
    let list = [...this.tabs.values()];
    if (filter?.spaceId !== undefined) {
      const resolved = this.resolveTaskSpaceInternal(filter.spaceId)?.spaceId ?? filter.spaceId;
      list = list.filter((t) => t.spaceId === resolved);
    }
    if (filter?.profileId !== undefined) {
      list = list.filter((t) => t.profileId === filter.profileId);
    }
    return list.map((t) => this.serializeTab(t));
  }

  getActiveTabId(): string | null {
    return this.activeTabId;
  }

  listDownloads(filter?: { spaceId?: string; tabId?: string }): DownloadInfo[] {
    return this.approvalBroker.downloads.list(filter);
  }

  /** Attributes a confirmation to its tab, else to the isolated TaskSpace or profile of the partition. */
  private approvalContext(lookup: ApprovalLookup): ApprovalContext {
    const tab = lookup.tabId
      ? this.tabs.get(lookup.tabId)
      : [...this.tabs.values()].find((t) => lookup.webContents && t.view.webContents === lookup.webContents);
    const space = tab?.spaceId
      ? this.taskSpaces.get(tab.spaceId)
      : [...this.taskSpaces.values()].find((s) => s.isolated && s.partition === lookup.partition);
    const profileId =
      tab?.profileId ??
      space?.profileId ??
      this.profiles.list().find((p) => p.partition === lookup.partition)?.id ??
      this.profiles.getActiveProfileId();
    return {
      tabId: tab?.tabId ?? null,
      spaceId: space?.spaceId ?? null,
      profileId,
      agent: space ? space.ownership === "agent" : this.isUnattended()
    };
  }

  /**
   * Nobody can answer a prompt on a hidden or headless window, so plain tabs then follow the agent
   * policy as well; otherwise a native picker would open on an invisible window and stall.
   */
  private isUnattended(): boolean {
    return this.options.headless === true || this.background.get().runInBackground;
  }

  private configureSession(partition: string): Session {
    const ses = session.fromPartition(partition);
    if (this.configuredPartitions.has(partition)) {
      return ses;
    }
    this.configuredPartitions.add(partition);

    ses.setUserAgent(buildCleanChromeUserAgent(ses.getUserAgent()));
    this.approvalBroker.attachSession(partition, ses);
    installInternalPages(ses, this.options.rendererDir);

    // Re-apply imported extensions and settings: Electron does not remember them across restarts.
    this.importer.attachSession(partition, ses);
    return ses;
  }

  private async loadTabUrl(tab: InternalTab, normalizedUrl: string): Promise<void> {
    tab.url = normalizedUrl;
    try {
      await tab.view.webContents.loadURL(normalizedUrl);
    } catch (err) {
      // Ignore ERR_ABORTED (-3) caused by rapid redirect/re-navigation.
      const code = (err as { code?: string; errno?: number } | undefined)?.errno;
      if (code !== -3) {
        throw err;
      }
    }
  }

  private wireWebContentsEvents(tab: InternalTab): void {
    const wc = tab.view.webContents;
    guardInternalNavigation(wc);
    wc.once("destroyed", () => this.handleTabDestroyed(tab));

    const syncNavigation = () => {
      if (wc.isDestroyed()) {
        return;
      }
      const rawUrl = wc.getURL();
      tab.url = rawUrl ? toDisplayUrl(rawUrl) : tab.url;
      tab.title = wc.getTitle() || tab.url;
      tab.canGoBack = wc.navigationHistory.canGoBack();
      tab.canGoForward = wc.navigationHistory.canGoForward();
      this.broadcastState();
    };

    wc.on("did-start-loading", () => {
      tab.isLoading = true;
      this.broadcastState();
    });

    wc.on("did-stop-loading", () => {
      tab.isLoading = false;
      syncNavigation();
    });

    wc.on("did-navigate", () => syncNavigation());
    wc.on("did-navigate-in-page", () => syncNavigation());

    wc.on("page-title-updated", (_event, title) => {
      if (!tab.url.startsWith(NEWTAB_SCHEME_URL)) {
        tab.title = title || tab.url;
        this.broadcastState();
      }
    });

    wc.on("page-favicon-updated", (_event, favicons) => {
      tab.favicon = favicons[0] ?? "";
      this.broadcastState();
    });

    // Open target="_blank" links as new tabs inside the same Profile/TaskSpace instead of popup OS windows.
    wc.setWindowOpenHandler(({ url }) => {
      if (blocksInternalNavigation(wc.getURL(), url)) {
        return { action: "deny" };
      }
      void this.createTab({
        url,
        profileId: tab.profileId,
        spaceId: tab.spaceId,
        activate: tab.spaceId === null || this.activeSpaceId === tab.spaceId
      });
      return { action: "deny" };
    });
  }

  private async discoverCdpTargetId(view: WebContentsView): Promise<string> {
    const dbg = view.webContents.debugger;
    const alreadyAttached = dbg.isAttached();
    try {
      if (!alreadyAttached) {
        dbg.attach("1.3");
      }
      const result = (await dbg.sendCommand("Target.getTargetInfo")) as {
        targetInfo?: { targetId?: string };
      };
      return result.targetInfo?.targetId ?? "";
    } catch {
      return "";
    } finally {
      if (!alreadyAttached && dbg.isAttached()) {
        try {
          dbg.detach();
        } catch {
          // Ignore detach race on closing webContents.
        }
      }
    }
  }

  private activateTabInternal(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) {
      return;
    }
    this.activeTabId = tabId;
    this.layoutActiveViews();
  }

  private layoutActiveViews(): void {
    if (!this.window || this.window.isDestroyed()) {
      return;
    }
    const bounds = this.computeViewportBounds();
    let activeView: WebContentsView | undefined;

    for (const tab of this.tabs.values()) {
      tab.view.setBounds(bounds);
      if (tab.tabId === this.activeTabId) {
        activeView = tab.view;
      }
    }

    // Place the active WebContentsView on top of the z-order while keeping background tabs sized for CDP.
    if (activeView) {
      this.window.contentView.addChildView(activeView);
    }
    // Popovers (profile menu, approval bubble) must stay above whichever page was just raised.
    this.overlay?.raise();
  }

  private computeViewportBounds(): { x: number; y: number; width: number; height: number } {
    if (!this.window || this.window.isDestroyed()) {
      return { x: 0, y: TOP_CHROME_HEIGHT, width: 1380, height: 880 - TOP_CHROME_HEIGHT };
    }
    const [contentW = 1380, contentH = 880] = this.window.getContentSize();
    return {
      x: 0,
      y: TOP_CHROME_HEIGHT,
      width: Math.max(200, contentW),
      height: Math.max(160, contentH - TOP_CHROME_HEIGHT)
    };
  }

  private destroyTab(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) {
      return;
    }
    this.tabs.delete(tabId);
    if (this.window && !this.window.isDestroyed()) {
      try {
        this.window.contentView.removeChildView(tab.view);
      } catch {
        // Ignore if already removed.
      }
    }
    // Once Chromium has torn the page down the view no longer exposes its webContents.
    const contents = tab.view.webContents as WebContents | undefined;
    if (contents && !contents.isDestroyed()) {
      contents.close({ waitForBeforeUnload: false });
    }
  }

  private resolveTaskSpaceInternal(idOrName: string): InternalTaskSpace | undefined {
    const direct = this.taskSpaces.get(idOrName);
    if (direct) {
      return direct;
    }
    for (const space of this.taskSpaces.values()) {
      if (space.name === idOrName) {
        return space;
      }
    }
    return undefined;
  }

  private getTabsForSpace(spaceId: string): InternalTab[] {
    return [...this.tabs.values()].filter((t) => t.spaceId === spaceId);
  }

  private serializeTab(tab: InternalTab): TabInfo {
    return {
      tabId: tab.tabId,
      label: tab.label,
      targetId: tab.targetId,
      profileId: tab.profileId,
      spaceId: tab.spaceId,
      url: tab.url,
      title: tab.title,
      favicon: tab.favicon,
      isLoading: tab.isLoading,
      canGoBack: tab.canGoBack,
      canGoForward: tab.canGoForward,
      createdAt: tab.createdAt
    };
  }

  private serializeTaskSpace(space: InternalTaskSpace): TaskSpaceInfo {
    return {
      spaceId: space.spaceId,
      name: space.name,
      profileId: space.profileId,
      partition: space.partition,
      isolated: space.isolated,
      ownership: space.ownership,
      activeTabId: space.activeTabId,
      tabCount: this.getTabsForSpace(space.spaceId).length,
      createdAt: space.createdAt
    };
  }
}

function currentFrameColor(): string {
  return nativeTheme.shouldUseDarkColors ? FRAME_COLOR_DARK : FRAME_COLOR_LIGHT;
}

export function resolveElectronAssetPaths(metaUrl: string): {
  rendererDir: string;
  preloadPath: string;
} {
  const dir = path.dirname(fileURLToPath(metaUrl));
  return {
    rendererDir: path.join(dir, "renderer"),
    preloadPath: path.join(dir, "preload.cjs")
  };
}
