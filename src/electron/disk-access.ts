import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { defaultChromeBrowserRoots, isPermissionError, type ChromeBrowserRoot } from "../context/chrome-source.js";

/**
 * macOS keeps other apps' data folders (Chrome's included) behind Full Disk Access. Gordian can
 * see that the folder exists but cannot list it until the person turns Gordian on in
 * System Settings. Nothing here prompts: macOS never asks for Full Disk Access by itself.
 */
export type ChromeDataAccess = "granted" | "denied" | "absent";

/** System Settings → Privacy & Security → Full Disk Access (macOS 13 and later). */
export const FULL_DISK_ACCESS_SETTINGS_URL =
  "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_AllFiles";

const GUIDE_PREFS_FILE = "access-guide.json";

interface GuidePrefs {
  /** Set by "Not Now"; only stops the offer at launch, the guide still opens on request. */
  dismissedAt?: string;
}

export interface AccessGuideStatus {
  chromeData: ChromeDataAccess;
  guideOpen: boolean;
}

export interface AccessGuideOpenResult {
  opened: boolean;
  /** Gordian can already read Chrome's data (or Chrome is not installed): nothing to set up. */
  alreadyAllowed?: boolean;
  /** Why the guide could not be shown (no window to show it in). */
  reason?: string;
}

/** What the control API and settings page need from the guide. */
export interface AccessGuideApi {
  status(): Promise<AccessGuideStatus>;
  open(): Promise<AccessGuideOpenResult>;
}

export async function checkChromeDataAccess(
  roots: readonly ChromeBrowserRoot[] = defaultChromeBrowserRoots()
): Promise<ChromeDataAccess> {
  // Any blocked folder means "denied": macOS lets Gordian read folders some browsers leave
  // unprotected (an unused Chromium, say) while still blocking Chrome itself.
  let found = false;
  for (const { root } of roots) {
    if (!existsSync(root)) {
      continue;
    }
    found = true;
    try {
      await readdir(root);
    } catch (err) {
      if (!isPermissionError(err)) {
        throw err;
      }
      return "denied";
    }
  }
  return found ? "granted" : "absent";
}

export interface LaunchOfferInput {
  /** Started by the CLI, daemon or MCP server: nobody is necessarily at the screen. */
  agentLaunch: boolean;
  headless: boolean;
  access: ChromeDataAccess;
  dismissed: boolean;
}

/** The guide only offers itself to a person who opened Gordian and would be blocked from importing. */
export function shouldOfferAccessGuideAtLaunch(input: LaunchOfferInput): boolean {
  return !input.agentLaunch && !input.headless && !input.dismissed && input.access === "denied";
}

/** `/Applications/Gordian.app/Contents/MacOS/Gordian` → `/Applications/Gordian.app`. */
export function appBundlePath(executablePath: string): string | undefined {
  return /^(.*?\.app)\/Contents\/MacOS\/[^/]+$/.exec(executablePath)?.[1];
}

export async function isAccessGuideDismissed(stateDir: string): Promise<boolean> {
  const file = path.join(stateDir, GUIDE_PREFS_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[access-guide] Cannot read ${file}; offering the guide again:`, err);
    }
    return false;
  }
  try {
    return typeof (JSON.parse(text) as GuidePrefs).dismissedAt === "string";
  } catch (err) {
    console.warn(`[access-guide] Ignoring malformed ${file}:`, err);
    return false;
  }
}

export async function markAccessGuideDismissed(stateDir: string, now: Date = new Date()): Promise<void> {
  const file = path.join(stateDir, GUIDE_PREFS_FILE);
  const prefs: GuidePrefs = { dismissedAt: now.toISOString() };
  await mkdir(stateDir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(prefs, null, 2), "utf8");
  await rename(tmp, file);
}
