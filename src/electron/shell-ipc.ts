import path from "node:path";
import { app, ipcMain, nativeImage, type Extension, type IpcMainInvokeEvent } from "electron";
import type { GordianBrowserEngine } from "./browser-engine.js";
import type { ApprovalDecision, PendingApproval } from "./contracts.js";
import { popupGroupMenu, popupToolbarMenu, type MenuPoint } from "./menu.js";
import { openHumanTab, openSettingsPage } from "./shell-actions.js";
import type { OverlayAnchor, OverlayKind, OverlayPlacement, OverlayRequest } from "./shell-overlay.js";
import type { ProfileInfo, TaskOwnership } from "./types.js";

/** Square size the extensions menu draws icons at (2x for Retina). */
const EXTENSION_ICON_SIZE = 32;
const OVERLAY_KINDS: readonly OverlayKind[] = ["profile", "extensions", "approval"];
const OVERLAY_PLACEMENTS: readonly OverlayPlacement[] = ["anchor", "page"];
const APP_BUNDLE_SUFFIX = /\.app$/i;
const SETTINGS_SECTIONS = new Set(["profiles", "import", "background", "approvals"]);

interface ExtensionSummary {
  id: string;
  name: string;
  /** data: URL, or null when the extension ships no usable icon. */
  icon: string | null;
}

export interface OverlayData {
  profiles: ProfileInfo[];
  activeProfileId: string;
  runInBackground: boolean;
  extensions: ExtensionSummary[];
  approval: PendingApproval | null;
  /** Name of the app that opens an external link (e.g. "zoom.us"), empty when unknown. */
  externalApp: string;
}

/** What the person typed into a page dialog or sign-in sheet; only strings are passed on. */
interface ApprovalAnswer {
  promptText?: unknown;
  username?: unknown;
  password?: unknown;
}

type ShellHandler = (event: IpcMainInvokeEvent, ...args: never[]) => unknown;

/** Registers every IPC channel the browser frame (shell + overlay popovers) uses. */
export function registerShellIpc(engine: GordianBrowserEngine): void {
  // Only Gordian's own frame may drive these; web pages never get the shell preload, this is defence in depth.
  const handle = (channel: string, handler: ShellHandler) => {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      const overlay = engine.getOverlay();
      const shell = engine.getWindow()?.webContents;
      if (event.sender !== shell && event.sender !== overlay?.webContents) {
        throw new Error(`Rejected ${channel} from an untrusted sender`);
      }
      return (handler as (event: IpcMainInvokeEvent, ...rest: unknown[]) => unknown)(event, ...args);
    });
  };
  registerTabIpc(engine, handle);
  registerProfileIpc(engine, handle);
  registerTaskIpc(engine, handle);
  registerOverlayIpc(engine, handle);
}

type Handle = (channel: string, handler: ShellHandler) => void;

function registerTabIpc(engine: GordianBrowserEngine, handle: Handle): void {
  handle("gordian:get-state", () => engine.getStateSnapshot());
  handle("gordian:tab:create", (_event, url?: string) => openHumanTab(engine, url));
  handle("gordian:tab:activate", (_event, tabId: string) => engine.activateTab(tabId));
  handle("gordian:tab:close", (_event, tabId: string) => engine.closeTab(tabId));
  handle("gordian:tab:navigate", (_event, tabId: string, url: string) => engine.navigateTab(tabId, url));
  handle("gordian:tab:back", (_event, tabId: string) => engine.goBack(tabId));
  handle("gordian:tab:forward", (_event, tabId: string) => engine.goForward(tabId));
  handle("gordian:tab:reload", (_event, tabId: string) => engine.reloadTab(tabId));
  handle("gordian:shell:toolbar-menu", (_event, point: MenuPoint) =>
    popupToolbarMenu(engine, toPoint(point))
  );
  handle("gordian:shell:open-settings", (_event, section?: string) =>
    openSettingsPage(engine, section && SETTINGS_SECTIONS.has(section) ? section : undefined)
  );
}

function registerProfileIpc(engine: GordianBrowserEngine, handle: Handle): void {
  handle("gordian:profile:create", async (_event, name: string) => {
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (!trimmed) {
      throw new Error("Profile name is required");
    }
    engine.getOverlay()?.close();
    return engine.createProfile(trimmed, true);
  });
  handle("gordian:profile:switch", (_event, profileId: string) => {
    engine.getOverlay()?.close();
    return engine.switchProfile(profileId);
  });
  handle("gordian:background:set", (_event, runInBackground: boolean) =>
    engine.background.set({ runInBackground: runInBackground === true })
  );
}

function registerTaskIpc(engine: GordianBrowserEngine, handle: Handle): void {
  handle("gordian:taskspace:select", (_event, spaceId: string | null) => engine.selectTaskSpace(spaceId));
  handle("gordian:taskspace:close", (_event, spaceId: string) => engine.closeTaskSpace(spaceId));
  handle("gordian:taskspace:ownership", (_event, spaceId: string, ownership: TaskOwnership) => {
    if (ownership !== "agent" && ownership !== "human") {
      throw new Error('ownership must be "agent" or "human"');
    }
    return engine.setTaskOwnership(spaceId, ownership);
  });
  handle("gordian:shell:group-menu", (_event, spaceId: string, point: MenuPoint) =>
    popupGroupMenu(engine, spaceId, toPoint(point))
  );
  handle("gordian:approval:resolve", (_event, id: string, decision: "allow" | "deny", answer?: ApprovalAnswer) => {
    if (decision !== "allow" && decision !== "deny") {
      throw new Error('decision must be "allow" or "deny"');
    }
    // Sign-in credentials go straight to Chromium through the approval; they are never logged or returned.
    // Resolve before closing: if the answer is rejected, the popover stays up so the person can retry.
    const resolved = engine.approvals.resolve(id, toDecision(decision, answer), "human");
    engine.getOverlay()?.close("approval");
    return { id: resolved.id, decision: resolved.decision };
  });
}

function registerOverlayIpc(engine: GordianBrowserEngine, handle: Handle): void {
  handle("gordian:overlay:open", (_event, request: OverlayRequest) => {
    engine.getOverlay()?.open(toOverlayRequest(request));
  });
  handle("gordian:overlay:close", (_event, kind?: OverlayKind) => {
    engine.getOverlay()?.close(kind && OVERLAY_KINDS.includes(kind) ? kind : undefined);
  });
  handle("gordian:overlay:resize", (_event, height: number) => {
    engine.getOverlay()?.setBubbleHeight(Number(height));
  });
  handle("gordian:overlay:data", (_event, request: OverlayRequest): OverlayData => {
    const state = engine.getStateSnapshot();
    const approvalId = request?.approvalId;
    const approval = approvalId ? (engine.approvals.list().find((a) => a.id === approvalId) ?? null) : null;
    return {
      profiles: state.profiles,
      activeProfileId: state.activeProfileId,
      runInBackground: engine.background.get().runInBackground,
      extensions: request?.kind === "extensions" ? listActiveTabExtensions(engine) : [],
      approval,
      externalApp: approval?.kind === "external-protocol" ? externalAppName(approval) : ""
    };
  });
}

function toPoint(raw: MenuPoint): MenuPoint {
  return { x: Number(raw?.x) || 0, y: Number(raw?.y) || 0 };
}

function toOverlayRequest(raw: OverlayRequest): OverlayRequest {
  if (!raw || !OVERLAY_KINDS.includes(raw.kind)) {
    throw new Error(`Unknown popover: ${String(raw?.kind)}`);
  }
  const anchor: OverlayAnchor = {
    x: Number(raw.anchor?.x) || 0,
    y: Number(raw.anchor?.y) || 0,
    width: Number(raw.anchor?.width) || 0,
    height: Number(raw.anchor?.height) || 0
  };
  return {
    kind: raw.kind,
    anchor,
    ...(typeof raw.approvalId === "string" ? { approvalId: raw.approvalId } : {}),
    ...(raw.focusNewProfile === true ? { focusNewProfile: true } : {}),
    ...(OVERLAY_PLACEMENTS.includes(raw.placement as OverlayPlacement) ? { placement: raw.placement } : {})
  };
}

function toDecision(decision: "allow" | "deny", answer: ApprovalAnswer | undefined): ApprovalDecision {
  if (decision === "deny" || !answer) {
    return { decision };
  }
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  const promptText = text(answer.promptText);
  const username = text(answer.username);
  const password = text(answer.password);
  return {
    decision,
    ...(promptText !== undefined ? { promptText } : {}),
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {})
  };
}

function externalAppName(approval: PendingApproval): string {
  const scheme = approval.detail.scheme;
  if (typeof scheme !== "string" || !scheme) {
    return "";
  }
  return app.getApplicationNameForProtocol(`${scheme}:`).replace(APP_BUNDLE_SUFFIX, "");
}

function listActiveTabExtensions(engine: GordianBrowserEngine): ExtensionSummary[] {
  const tabId = engine.getActiveTabId();
  const ses = tabId ? engine.getTabSession(tabId) : undefined;
  if (!ses) {
    return [];
  }
  return ses.extensions
    .getAllExtensions()
    .map((ext) => ({ id: ext.id, name: ext.name, icon: readExtensionIcon(ext) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function readExtensionIcon(ext: Extension): string | null {
  const icons = (ext.manifest as { icons?: Record<string, string> } | undefined)?.icons;
  if (!icons) {
    return null;
  }
  const sizes = Object.keys(icons)
    .map(Number)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const size = sizes.find((s) => s >= EXTENSION_ICON_SIZE) ?? sizes[sizes.length - 1];
  const relative = size === undefined ? undefined : icons[String(size)];
  if (!relative) {
    return null;
  }
  const image = nativeImage.createFromPath(path.join(ext.path, relative));
  if (image.isEmpty()) {
    return null;
  }
  return image.resize({ width: EXTENSION_ICON_SIZE, height: EXTENSION_ICON_SIZE }).toDataURL();
}
