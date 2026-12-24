import path from "node:path";
import {
  BrowserWindow,
  ipcMain,
  nativeImage,
  nativeTheme,
  screen,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type NativeImage
} from "electron";
import {
  FULL_DISK_ACCESS_SETTINGS_URL,
  appBundlePath,
  checkChromeDataAccess,
  isAccessGuideDismissed,
  markAccessGuideDismissed,
  shouldOfferAccessGuideAtLaunch,
  type AccessGuideApi,
  type AccessGuideOpenResult,
  type AccessGuideStatus,
  type ChromeDataAccess
} from "./disk-access.js";

const CHANNEL_PREFIX = "gordian-access-guide:";
const ACCESS_CHANGED_CHANNEL = `${CHANNEL_PREFIX}access-changed`;
const GUIDE_FILE = "access-guide.html";
const GUIDE_PRELOAD_FILE = "access-guide-preload.cjs";
/** Copied next to the preloads at build time from assets/, so dev and packaged builds show the same icon. */
const APP_ICON_FILE = "Gordian.icns";
const GUIDE_WIDTH = 440;
const GUIDE_INITIAL_HEIGHT = 320;
const GUIDE_MIN_HEIGHT = 120;
const GUIDE_MAX_HEIGHT = 560;
/** Distance from the screen edge, so the panel sits beside System Settings rather than over it. */
const SCREEN_MARGIN = 32;
/** Re-check while the guide is open, so turning the switch on is noticed without a click. */
const POLL_INTERVAL_MS = 2_000;
/** Long enough to read "Access allowed" before the panel closes itself. */
const GRANTED_CLOSE_DELAY_MS = 1_600;
const ICON_PREVIEW_SIZE = 128;
const DRAG_ICON_SIZE = 64;
const BACKGROUND_LIGHT = "#ffffff";
const BACKGROUND_DARK = "#292a2d";

export interface DiskAccessGuideOptions {
  stateDir: string;
  rendererDir: string;
  /** The shell preload; the guide's own preload sits next to it. */
  preloadPath: string;
  headless: boolean;
  checkAccess?: () => Promise<ChromeDataAccess>;
}

/**
 * Walks a person through turning on Full Disk Access: opens the right System Settings pane and
 * shows a small floating panel next to it holding a Gordian icon that can be dragged straight
 * into the list. The panel is non-activating, so clicking it keeps System Settings in front.
 */
export class DiskAccessGuide implements AccessGuideApi {
  private window: BrowserWindow | undefined;
  private poll: NodeJS.Timeout | undefined;
  private dragIcon: NativeImage | undefined;
  private closeTimer: NodeJS.Timeout | undefined;
  private ipcRegistered = false;
  private readonly bundlePath = appBundlePath(process.execPath) ?? process.execPath;
  private readonly iconPath: string;
  private readonly onThemeUpdated = (): void => {
    if (this.isOpen()) {
      this.window!.setBackgroundColor(guideBackground());
    }
  };

  constructor(private readonly options: DiskAccessGuideOptions) {
    this.iconPath = path.join(path.dirname(options.preloadPath), APP_ICON_FILE);
  }

  async status(): Promise<AccessGuideStatus> {
    return { chromeData: await this.check(), guideOpen: this.isOpen() };
  }

  async open(): Promise<AccessGuideOpenResult> {
    if (process.platform !== "darwin") {
      return { opened: false, reason: "Full Disk Access only exists on macOS." };
    }
    if (this.options.headless) {
      return { opened: false, reason: "Gordian is running without a window. Start it with a window to allow access." };
    }
    if ((await this.check()) !== "denied" && !this.isOpen()) {
      return { opened: false, alreadyAllowed: true };
    }
    this.registerIpc();
    await this.openSystemSettings();
    if (this.window && !this.window.isDestroyed()) {
      this.window.showInactive();
      return { opened: true };
    }
    await this.createWindow();
    this.startPolling();
    return { opened: true };
  }

  private isOpen(): boolean {
    return this.window !== undefined && !this.window.isDestroyed();
  }

  private check(): Promise<ChromeDataAccess> {
    return (this.options.checkAccess ?? checkChromeDataAccess)();
  }

  private async openSystemSettings(): Promise<void> {
    try {
      await shell.openExternal(FULL_DISK_ACCESS_SETTINGS_URL);
    } catch (err) {
      // The panel still explains where the setting lives, so a failed open is not fatal.
      console.warn("[access-guide] Cannot open System Settings:", err);
    }
  }

  private async createWindow(): Promise<void> {
    const area = screen.getPrimaryDisplay().workArea;
    const win = new BrowserWindow({
      width: GUIDE_WIDTH,
      height: GUIDE_INITIAL_HEIGHT,
      x: area.x + area.width - GUIDE_WIDTH - SCREEN_MARGIN,
      y: area.y + Math.round((area.height - GUIDE_INITIAL_HEIGHT) / 2),
      useContentSize: true,
      type: "panel",
      frame: false,
      show: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      acceptFirstMouse: true,
      title: "Gordian",
      backgroundColor: guideBackground(),
      webPreferences: {
        preload: path.join(path.dirname(this.options.preloadPath), GUIDE_PRELOAD_FILE),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false
      }
    });
    this.window = win;
    // Floating level keeps the panel above System Settings once that app comes to the front.
    win.setAlwaysOnTop(true, "floating");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    nativeTheme.on("updated", this.onThemeUpdated);
    win.on("closed", () => {
      this.stopPolling();
      this.cancelAutoClose();
      nativeTheme.off("updated", this.onThemeUpdated);
    });
    this.dragIcon = await this.loadIcon(DRAG_ICON_SIZE);
    await win.loadFile(path.join(this.options.rendererDir, GUIDE_FILE));
    win.showInactive();
  }

  /** Gordian's app icon, i.e. what the person will see in the settings list once it is added. */
  private async loadIcon(size: number): Promise<NativeImage> {
    for (const source of [this.iconPath, this.bundlePath]) {
      try {
        return await nativeImage.createThumbnailFromPath(source, { width: size, height: size });
      } catch (err) {
        console.warn(`[access-guide] Cannot load an icon from ${source}:`, err);
      }
    }
    return nativeImage.createEmpty();
  }

  private startPolling(): void {
    this.stopPolling();
    this.poll = setInterval(() => void this.refresh(), POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (this.poll) {
      clearInterval(this.poll);
      this.poll = undefined;
    }
  }

  private async refresh(): Promise<ChromeDataAccess> {
    let access: ChromeDataAccess;
    try {
      access = await this.check();
    } catch (err) {
      console.warn("[access-guide] Cannot check access to Chrome data:", err);
      return "denied";
    }
    if (!this.isOpen()) {
      return access;
    }
    this.window!.webContents.send(ACCESS_CHANGED_CHANNEL, access);
    if (access !== "denied") {
      // Nothing left to do: show the confirmation briefly, then get out of the way.
      this.stopPolling();
      this.closeTimer = setTimeout(() => this.close(), GRANTED_CLOSE_DELAY_MS);
    }
    return access;
  }

  private cancelAutoClose(): void {
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = undefined;
    }
  }

  private close(): void {
    this.stopPolling();
    this.cancelAutoClose();
    if (this.isOpen()) {
      this.window!.close();
    }
  }

  private registerIpc(): void {
    if (this.ipcRegistered) {
      return;
    }
    this.ipcRegistered = true;
    this.handle("info", async () => ({
      access: await this.check(),
      iconDataUrl: (await this.loadIcon(ICON_PREVIEW_SIZE)).toDataURL()
    }));
    this.handle("open-settings", () => this.openSystemSettings());
    this.handle("not-now", async () => {
      await markAccessGuideDismissed(this.options.stateDir);
      this.close();
    });
    this.handle("close", () => this.close());
    this.handle("resize", (_event, height) => this.resizeTo(height));
    ipcMain.on(`${CHANNEL_PREFIX}start-drag`, (event: IpcMainEvent) => {
      if (!this.isOwnSender(event.sender) || !this.dragIcon || this.dragIcon.isEmpty()) {
        return;
      }
      // Dropping the bundle on the Full Disk Access list adds Gordian, as dragging it from Finder does.
      event.sender.startDrag({ file: this.bundlePath, icon: this.dragIcon });
    });
  }

  private handle(name: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
    ipcMain.handle(`${CHANNEL_PREFIX}${name}`, (event, ...args: unknown[]) => {
      if (!this.isOwnSender(event.sender)) {
        throw new Error("Only the access guide may use this channel.");
      }
      return handler(event, ...args);
    });
  }

  private isOwnSender(sender: Electron.WebContents): boolean {
    return this.isOpen() && sender === this.window!.webContents;
  }

  private resizeTo(height: unknown): void {
    if (typeof height !== "number" || !Number.isFinite(height) || !this.isOpen()) {
      return;
    }
    const clamped = Math.min(GUIDE_MAX_HEIGHT, Math.max(GUIDE_MIN_HEIGHT, Math.ceil(height)));
    this.window!.setContentSize(GUIDE_WIDTH, clamped);
  }
}

function guideBackground(): string {
  return nativeTheme.shouldUseDarkColors ? BACKGROUND_DARK : BACKGROUND_LIGHT;
}

/** At launch, offers the guide to a person who opened Gordian and cannot import yet. */
export async function offerAccessGuideAtLaunch(
  guide: DiskAccessGuide,
  stateDir: string,
  launch: { agentLaunch: boolean; headless: boolean }
): Promise<void> {
  if (launch.agentLaunch || launch.headless) {
    return;
  }
  try {
    const access = await checkChromeDataAccess();
    const dismissed = await isAccessGuideDismissed(stateDir);
    if (shouldOfferAccessGuideAtLaunch({ ...launch, access, dismissed })) {
      await guide.open();
    }
  } catch (err) {
    console.warn("[access-guide] Could not offer the Full Disk Access guide:", err);
  }
}
