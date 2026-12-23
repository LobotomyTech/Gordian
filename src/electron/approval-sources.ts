import { existsSync } from "node:fs";
import path from "node:path";
import type { Session, WebContents } from "electron";
import { ApprovalError, type ApprovalCenter, type ApprovalContext } from "./approvals.js";
import { DISPLAY_CAPTURE_PERMISSION, DeviceApprovals, type DeviceRuntime } from "./approval-devices.js";
import type { ApprovalDecision } from "./contracts.js";
import { DownloadTracker, originOf, type ApprovalHost } from "./downloads.js";
import { FrameHooks, dispatchFileChooserCancel } from "./approval-frames.js";

/** Granted without asking: needed for copy/paste and video fullscreen to behave like Chrome. */
const AUTO_ALLOWED_PERMISSIONS = new Set(["clipboard-read", "clipboard-sanitized-write", "fullscreen"]);

/**
 * Permissions whose check must agree with the request policy. Others keep Electron's default
 * check result so unrelated features (e.g. local fetches from internal pages) are not affected.
 */
const POLICY_CHECKED_PERMISSIONS = new Set([
  "notifications",
  "geolocation",
  "midi",
  "midiSysex",
  "idle-detection",
  "window-management",
  "local-fonts",
  "storage-access",
  "top-level-storage-access",
  "pointerLock",
  "keyboardLock",
  "sensors",
  "display-capture"
]);

const PERMISSION_TITLES: Record<string, string> = {
  notifications: "Show notifications",
  geolocation: "Know your location",
  midi: "Use your MIDI devices",
  midiSysex: "Use your MIDI devices",
  "display-capture": "Share your screen",
  "idle-detection": "Know when you're using this device",
  "window-management": "Manage windows on all your displays",
  "local-fonts": "Use fonts on your computer",
  "storage-access": "Use cookies and site data",
  "top-level-storage-access": "Use cookies and site data",
  pointerLock: "Lock your mouse pointer",
  keyboardLock: "Use your keyboard shortcuts",
  hid: "Connect to a device",
  serial: "Connect to a device",
  usb: "Connect to a device"
};
const FALLBACK_PERMISSION_TITLE = "Use a feature of your device";

// Electron's internal JS-dialog hook; owning it keeps native message boxes off screen.
const RUN_DIALOG_EVENT = "-run-dialog";
const CANCEL_DIALOGS_EVENT = "-cancel-dialogs";
const DEBUGGER_PROTOCOL_VERSION = "1.3";
const DIALOG_PREVIEW_CHARS = 120;
const DIALOG_DETAIL_CHARS = 2_000;

interface RunDialogInfo {
  frame?: { url?: string } | null;
  dialogType: "alert" | "confirm" | "prompt";
  messageText: string;
  defaultPromptText: string;
}
type RunDialogCallback = (success: boolean, userInput: string) => void;

interface PermissionDetailsLike {
  requestingUrl?: string;
  mediaTypes?: string[];
  externalURL?: string;
}

interface TrackedTab {
  webContents: WebContents;
  intercepting: boolean | undefined;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function permissionTitle(permission: string, details: PermissionDetailsLike): string {
  if (permission === "media") {
    const types = new Set(details.mediaTypes ?? []);
    if (types.has("video") && types.has("audio")) {
      return "Use your camera and microphone";
    }
    return types.has("video") ? "Use your camera" : "Use your microphone";
  }
  return PERMISSION_TITLES[permission] ?? FALLBACK_PERMISSION_TITLE;
}

function dialogTitle(type: RunDialogInfo["dialogType"], message: string): string {
  const preview = clip(message.replace(/\s+/g, " ").trim(), DIALOG_PREVIEW_CHARS);
  if (type === "confirm") {
    return `Confirm: ${preview}`;
  }
  return type === "prompt" ? `Answer: ${preview}` : `Page message: ${preview}`;
}

function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl;
  }
}

/** Routes every Chromium confirmation for Gordian sessions and tabs into the ApprovalCenter. */
export class ApprovalBroker {
  readonly downloads: DownloadTracker;
  readonly devices: DeviceApprovals;
  private readonly frames: FrameHooks;
  private readonly grants = new Map<string, boolean>();
  private readonly tabs = new Map<string, TrackedTab>();
  private interceptFingerprint = "";

  constructor(
    private readonly center: ApprovalCenter,
    private readonly host: ApprovalHost,
    stateDir: string,
    deviceRuntime: DeviceRuntime
  ) {
    this.downloads = new DownloadTracker(center, host, stateDir);
    this.devices = new DeviceApprovals(center, host, deviceRuntime);
    this.frames = new FrameHooks({
      center,
      downloads: this.downloads,
      context: (tabId) => this.context(tabId),
      interceptsFileChooser: (tabId) => this.tabs.get(tabId)?.intercepting ?? true
    });
    center.onChange(() => {
      const policy = center.getPolicy();
      const fingerprint = `${policy.agent["file-chooser"]}|${policy.human["file-chooser"]}`;
      if (fingerprint !== this.interceptFingerprint) {
        this.interceptFingerprint = fingerprint;
        this.refreshInterception();
      }
    });
  }

  attachSession(partition: string, ses: Session): void {
    ses.setPermissionRequestHandler((webContents, permission, callback, details) =>
      this.onPermissionRequest(partition, webContents, permission, callback, details as PermissionDetailsLike)
    );
    ses.setPermissionCheckHandler((webContents, permission, requestingOrigin) =>
      this.checkPermission(partition, webContents, permission, requestingOrigin)
    );
    this.downloads.attachSession(partition, ses);
    this.devices.attachSession(partition, ses);
  }

  attachTab(tabId: string, wc: WebContents): void {
    this.tabs.set(tabId, { webContents: wc, intercepting: undefined });
    this.wireJsDialogs(tabId, wc);
    this.attachDebugger(tabId, wc);
    this.wireNavigationPrompts(tabId, wc);
    this.devices.attachTab(tabId, wc);
    wc.once("destroyed", () => {
      this.tabs.delete(tabId);
      this.center.dropWhere((approval) => approval.tabId === tabId && approval.kind !== "download");
    });
  }

  /** File-chooser interception follows the policy: "allow" lets the native picker open. */
  refreshInterception(): void {
    for (const tabId of this.tabs.keys()) {
      this.syncInterception(tabId);
    }
  }

  private context(tabId: string): ApprovalContext {
    return this.host.contextFor({ tabId });
  }

  private onPermissionRequest(
    partition: string,
    webContents: WebContents | null,
    permission: string,
    callback: (granted: boolean) => void,
    details: PermissionDetailsLike
  ): void {
    // Screen sharing is asked each time by the display-media handler; asking here as well would ask
    // twice and remember a grant per origin.
    if (AUTO_ALLOWED_PERMISSIONS.has(permission) || permission === DISPLAY_CAPTURE_PERMISSION) {
      callback(true);
      return;
    }
    const origin = originOf(details.requestingUrl ?? webContents?.getURL());
    const external = permission === "openExternal";
    // Media prompts depend on the requested devices, so they are asked each time like Chrome's bubble.
    const grantKey = external || permission === "media" ? undefined : `${partition}\n${origin}\n${permission}`;
    const remembered = grantKey ? this.grants.get(grantKey) : undefined;
    if (remembered !== undefined) {
      callback(remembered);
      return;
    }
    const scheme = external ? (details.externalURL ?? "").split(":")[0] ?? "" : "";
    this.center.submit({
      kind: external ? "external-protocol" : "permission",
      context: this.host.contextFor({ webContents, partition }),
      origin,
      title: external ? `Open ${scheme} link in another app` : permissionTitle(permission, details),
      detail: external
        ? { scheme }
        : { permission, mediaTypes: details.mediaTypes?.join(",") ?? null },
      apply: (decision, by) => {
        const granted = decision.decision === "allow";
        if (grantKey && (by === "agent" || by === "human")) {
          this.grants.set(grantKey, granted);
        }
        callback(granted);
      }
    });
  }

  private checkPermission(
    partition: string,
    webContents: WebContents | null,
    permission: string,
    requestingOrigin: string
  ): boolean {
    if (AUTO_ALLOWED_PERMISSIONS.has(permission) || !POLICY_CHECKED_PERMISSIONS.has(permission)) {
      return true;
    }
    const remembered = this.grants.get(`${partition}\n${originOf(requestingOrigin)}\n${permission}`);
    if (remembered !== undefined) {
      return remembered;
    }
    const context = this.host.contextFor({ webContents, partition });
    return this.center.actionFor("permission", context) === "allow";
  }

  private wireJsDialogs(tabId: string, wc: WebContents): void {
    const emitter = wc as unknown as NodeJS.EventEmitter;
    if (emitter.listenerCount(RUN_DIALOG_EVENT) === 0) {
      console.warn(`[approvals] Electron did not register ${RUN_DIALOG_EVENT}; JS dialogs may show natively`);
    }
    emitter.removeAllListeners(RUN_DIALOG_EVENT);
    emitter.on(RUN_DIALOG_EVENT, (info: RunDialogInfo, callback: RunDialogCallback) =>
      this.onJsDialog(tabId, wc, info, callback)
    );
    emitter.on(CANCEL_DIALOGS_EVENT, () =>
      this.center.dropWhere((approval) => approval.tabId === tabId && approval.kind === "dialog")
    );
  }

  private onJsDialog(tabId: string, wc: WebContents, info: RunDialogInfo, callback: RunDialogCallback): void {
    const message = info.messageText ?? "";
    const defaultPrompt = info.defaultPromptText ?? "";
    this.center.submit({
      kind: "dialog",
      context: this.context(tabId),
      origin: originOf(info.frame?.url ?? wc.getURL()),
      title: dialogTitle(info.dialogType, message),
      detail: {
        dialogType: info.dialogType,
        message: clip(message, DIALOG_DETAIL_CHARS),
        ...(info.dialogType === "prompt" ? { defaultPrompt } : {})
      },
      apply: (decision) => {
        const accepted = decision.decision === "allow";
        const input = accepted && info.dialogType === "prompt" ? (decision.promptText ?? defaultPrompt) : "";
        callback(accepted, input);
      }
    });
  }

  /**
   * A debugger session lives as long as the tab: it intercepts file choosers (Electron never routes
   * them to external CDP clients) and notices when an external client answers a JS dialog.
   */
  private attachDebugger(tabId: string, wc: WebContents): void {
    const dbg = wc.debugger;
    try {
      if (!dbg.isAttached()) {
        dbg.attach(DEBUGGER_PROTOCOL_VERSION);
      }
    } catch (err) {
      console.warn(`[approvals] Cannot attach to tab ${tabId}; file choosers will not be intercepted:`, err);
      return;
    }
    dbg.on("message", (_event, method, params, sessionId) => {
      if (method === "Page.fileChooserOpened") {
        // Choosers in cross-origin iframes arrive on the frame's session and must be answered there.
        this.onFileChooser(tabId, wc, params as { mode?: string; backendNodeId?: number }, sessionId || undefined);
      } else if (method === "Page.javascriptDialogClosed") {
        const result = (params as { result?: boolean }).result === true;
        for (const approval of this.center.list({ tabId })) {
          if (approval.kind === "dialog") {
            this.center.markHandled(approval.id, result ? "allow" : "deny", "agent");
          }
        }
      }
    });
    dbg.on("detach", (_event, reason) => {
      if (!wc.isDestroyed()) {
        console.warn(`[approvals] Tab ${tabId} lost its debugger session: ${reason}`);
      }
    });
    // Page.enable only answers after the first navigation, so it must not be awaited here.
    dbg.sendCommand("Page.enable").catch((err: unknown) => this.logDebuggerFailure(tabId, wc, "Page.enable", err));
    this.syncInterception(tabId);
    this.frames.install(tabId, wc);
  }

  private syncInterception(tabId: string): void {
    const tracked = this.tabs.get(tabId);
    if (!tracked || tracked.webContents.isDestroyed() || !tracked.webContents.debugger.isAttached()) {
      return;
    }
    const enabled = this.center.actionFor("file-chooser", this.context(tabId)) !== "allow";
    if (tracked.intercepting === enabled) {
      return;
    }
    tracked.intercepting = enabled;
    for (const sessionId of [undefined, ...this.frames.sessionsOf(tabId)]) {
      tracked.webContents.debugger
        .sendCommand("Page.setInterceptFileChooserDialog", { enabled }, sessionId)
        .catch((err: unknown) =>
          this.logDebuggerFailure(tabId, tracked.webContents, "Page.setInterceptFileChooserDialog", err)
        );
    }
  }

  private onFileChooser(
    tabId: string,
    wc: WebContents,
    params: { mode?: string; backendNodeId?: number },
    sessionId: string | undefined
  ): void {
    const mode = params.mode ?? "selectSingle";
    const multiple = mode === "selectMultiple";
    this.center.submit({
      kind: "file-chooser",
      context: this.context(tabId),
      origin: originOf(wc.getURL()),
      title: multiple ? "Choose files to upload" : "Choose a file to upload",
      detail: { mode },
      validate: (decision) => validateChosenFiles(decision, multiple),
      apply: (decision) => {
        const backendNodeId = wc.isDestroyed() ? undefined : params.backendNodeId;
        if (decision.decision === "deny" || !decision.files?.length) {
          // Pages (and the picker hooks) learn about the refusal the way Chrome reports a dismissed panel.
          if (backendNodeId !== undefined) {
            dispatchFileChooserCancel(wc, backendNodeId, sessionId).catch((err: unknown) =>
              this.logDebuggerFailure(tabId, wc, "file chooser cancel", err)
            );
          }
          return;
        }
        if (backendNodeId === undefined) {
          throw new ApprovalError(410, "The page no longer has this file field");
        }
        wc.debugger
          .sendCommand("DOM.setFileInputFiles", { backendNodeId, files: decision.files }, sessionId)
          .catch((err: unknown) => this.logDebuggerFailure(tabId, wc, "DOM.setFileInputFiles", err));
      }
    });
  }

  private wireNavigationPrompts(tabId: string, wc: WebContents): void {
    wc.on("login", (event, details, authInfo, callback) => {
      event.preventDefault();
      const target = authInfo.isProxy ? `proxy ${authInfo.host}:${authInfo.port}` : hostOf(details.url);
      this.center.submit({
        kind: "basic-auth",
        context: this.context(tabId),
        origin: originOf(details.url),
        title: `Sign in to ${target}`,
        detail: { host: authInfo.host, realm: authInfo.realm, scheme: authInfo.scheme, isProxy: authInfo.isProxy },
        validate: (decision) => {
          if (!decision.username) {
            throw new ApprovalError(400, "username is required to sign in");
          }
        },
        // Credentials go straight to Chromium; they are never stored or logged here.
        apply: (decision) =>
          decision.decision === "allow" && decision.username
            ? callback(decision.username, decision.password ?? "")
            : callback()
      });
    });
    wc.on("certificate-error", (event, url, error, _certificate, callback, isMainFrame) => {
      event.preventDefault();
      this.center.submit({
        kind: "certificate",
        context: this.context(tabId),
        origin: originOf(url),
        title: `Continue to ${hostOf(url)} (connection not private)`,
        detail: { host: hostOf(url), error, isMainFrame },
        apply: (decision) => callback(decision.decision === "allow")
      });
    });
    // The unload decision is synchronous, so "ask" cannot wait and stays on the page.
    wc.on("will-prevent-unload", (event) => {
      this.center.submit({
        kind: "beforeunload",
        context: this.context(tabId),
        origin: originOf(wc.getURL()),
        title: "Leave site",
        detail: {},
        askFallback: "deny",
        apply: (decision) => {
          if (decision.decision === "allow") {
            event.preventDefault();
          }
        }
      });
    });
  }

  private logDebuggerFailure(tabId: string, wc: WebContents, command: string, err: unknown): void {
    if (!wc.isDestroyed()) {
      console.warn(`[approvals] ${command} failed for tab ${tabId}:`, err);
    }
  }
}

function validateChosenFiles(decision: ApprovalDecision, multiple: boolean): void {
  const files = decision.files ?? [];
  if (files.length === 0) {
    throw new ApprovalError(400, "files is required to allow a file chooser");
  }
  if (!multiple && files.length > 1) {
    throw new ApprovalError(400, "This field accepts a single file");
  }
  for (const file of files) {
    if (!path.isAbsolute(file) || !existsSync(file)) {
      throw new ApprovalError(400, `File not found: ${file}`);
    }
  }
}
