import type { GordianBrowserEngine } from "./browser-engine.js";
import type { TabInfo } from "./types.js";

/** Messages the main process sends to the shell renderer for actions that start from native menus. */
export const SHELL_COMMAND_CHANNEL = "gordian:shell:command";
export type ShellCommand = "new-profile";

const SETTINGS_URL = "gordian://settings";

/** Opens an ungrouped tab in the active profile, like Chrome's "+" and ⌘T (never inside a task group). */
export function openHumanTab(engine: GordianBrowserEngine, url?: string): Promise<TabInfo> {
  return engine.createTab({
    ...(url !== undefined ? { url } : {}),
    profileId: engine.getStateSnapshot().activeProfileId,
    spaceId: null,
    activate: true
  });
}

/** Focuses the profile's existing settings tab (navigating it to `section`) or opens a new one. */
export async function openSettingsPage(engine: GordianBrowserEngine, section?: string): Promise<void> {
  const url = section ? `${SETTINGS_URL}/${section}` : SETTINGS_URL;
  const state = engine.getStateSnapshot();
  const existing = state.allTabs.find(
    (t) => t.spaceId === null && t.profileId === state.activeProfileId && t.url.startsWith(SETTINGS_URL)
  );
  if (!existing) {
    await openHumanTab(engine, url);
    return;
  }
  engine.activateTab(existing.tabId);
  if (existing.url !== url) {
    await engine.navigateTab(existing.tabId, url);
  }
}

export function sendShellCommand(engine: GordianBrowserEngine, command: ShellCommand): void {
  const window = engine.getWindow();
  if (!window || window.isDestroyed()) {
    return;
  }
  window.webContents.focus();
  window.webContents.send(SHELL_COMMAND_CHANNEL, command);
}

/** Logs failures of fire-and-forget UI actions with enough context to trace them. */
export function reportActionError(action: string): (err: unknown) => void {
  return (err) => console.error(`Gordian shell: ${action} failed:`, err);
}
