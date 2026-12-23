import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { powerSaveBlocker, type BrowserWindow } from "electron";
import type { BackgroundControllerApi, BackgroundSettings } from "./contracts.js";

const SETTINGS_FILE_NAME = "background.json";
const DEFAULT_SETTINGS: BackgroundSettings = { runInBackground: false };

/**
 * Keeps Gordian serving agents while nobody is looking at it: persists the "Run in Background"
 * preference, turns window close into hide while it is on, and holds an app-suspension blocker
 * (which also opts out of macOS App Nap) whenever agents have work or background mode is on.
 */
export class BackgroundController implements BackgroundControllerApi {
  private settings: BackgroundSettings = { ...DEFAULT_SETTINGS };
  private readonly settingsPath: string;
  private readonly listeners = new Set<() => void>();
  private blockerId: number | null = null;
  private agentWorkActive = false;
  private quitting = false;

  constructor(stateDir: string) {
    this.settingsPath = path.join(stateDir, SETTINGS_FILE_NAME);
  }

  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.settingsPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error(`[background] Failed to read ${this.settingsPath}; using defaults:`, err);
      }
      this.syncPowerBlocker();
      return;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<BackgroundSettings>;
      this.settings = {
        runInBackground: parsed.runInBackground === true
      };
    } catch (err) {
      console.error(`[background] Ignoring malformed ${this.settingsPath}:`, err);
    }
    this.syncPowerBlocker();
  }

  get(): BackgroundSettings {
    return { ...this.settings };
  }

  async set(patch: Partial<BackgroundSettings>): Promise<BackgroundSettings> {
    if (patch.runInBackground !== undefined && typeof patch.runInBackground !== "boolean") {
      throw new TypeError("runInBackground must be a boolean");
    }
    this.settings = { ...this.settings, ...patch };
    await writeFile(this.settingsPath, JSON.stringify(this.settings, null, 2), "utf8");
    this.syncPowerBlocker();
    for (const listener of this.listeners) {
      listener();
    }
    return this.get();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Called by the engine whenever TaskSpaces change. */
  setAgentWorkActive(active: boolean): void {
    if (active === this.agentWorkActive) {
      return;
    }
    this.agentWorkActive = active;
    this.syncPowerBlocker();
  }

  isPowerBlockerActive(): boolean {
    return this.blockerId !== null && powerSaveBlocker.isStarted(this.blockerId);
  }

  /** Closing the window only hides it while background mode is on, unless the app is quitting. */
  attachWindow(window: BrowserWindow): void {
    window.on("close", (event) => {
      if (this.settings.runInBackground && !this.quitting) {
        event.preventDefault();
        window.hide();
      }
    });
    window.on("minimize", () => restartChildViewFrames(window));
  }

  markQuitting(): void {
    this.quitting = true;
    this.stopPowerBlocker();
  }

  private syncPowerBlocker(): void {
    const wanted = !this.quitting && (this.settings.runInBackground || this.agentWorkActive);
    if (wanted && !this.isPowerBlockerActive()) {
      // "prevent-app-suspension" keeps timers, network and rendering alive (and disables App Nap)
      // without keeping the display awake, so a locked screen does not stall agent work.
      this.blockerId = powerSaveBlocker.start("prevent-app-suspension");
    } else if (!wanted) {
      this.stopPowerBlocker();
    }
  }

  private stopPowerBlocker(): void {
    if (this.blockerId !== null && powerSaveBlocker.isStarted(this.blockerId)) {
      powerSaveBlocker.stop(this.blockerId);
    }
    this.blockerId = null;
  }
}

/**
 * On macOS a page view created while the window is animating into the Dock never receives
 * animation frames again (requestAnimationFrame stalls; timers and screenshots still work).
 * Re-showing each visible child view once the window has finished minimising reattaches its
 * frame source. Views that were deliberately hidden are left alone.
 */
function restartChildViewFrames(window: BrowserWindow): void {
  if (window.isDestroyed()) {
    return;
  }
  for (const view of window.contentView.children) {
    if (view.getVisible()) {
      view.setVisible(false);
      view.setVisible(true);
    }
  }
}
