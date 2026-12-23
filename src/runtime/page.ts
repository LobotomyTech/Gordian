import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CdpSendOptions, WebSocketCdpClient } from "../cdp/client.js";
import {
  AccessibilitySnapshotBuilder,
  type AccessibilitySnapshot,
  type RawAxNode,
  type SnapshotNode
} from "../snapshot/ax-snapshot.js";
import { applyCdpStealth, DEFAULT_STEALTH_PROFILE, type StealthProfile } from "../stealth/cdp-stealth.js";
import { PermissionPolicyEngine } from "../permissions/policy.js";
import {
  DialogOpenError,
  PageClosedError,
  PageCrashedError,
  SelectorSyntaxError,
  dialogFromApproval,
  listTabApprovals,
  resolveApproval,
  resolveExistingFiles,
  waitForFileChooserApproval,
  waitForTabApproval,
  waitForTabDownload,
  type DialogInfo,
  type PageControlBridge
} from "./page-bridge.js";
import {
  CHECK_POLL_MS,
  CHECK_SETTLE_MS,
  FILL_REJECT_FN,
  READ_CHECK_STATE_FN,
  SELECT_OPTIONS_FN,
  type CheckState
} from "./page-forms.js";
import { DEFAULT_NAVIGATION_TIMEOUT_MS, resolveTimeoutMs, warn } from "./timeouts.js";

export {
  DialogOpenError,
  PageClosedError,
  PageCrashedError,
  SelectorSyntaxError,
  type DialogInfo,
  type PageControlBridge
} from "./page-bridge.js";

/** Commands that still complete while a JS dialog blocks the renderer. */
const DIALOG_SAFE_METHODS = new Set(["Page.handleJavaScriptDialog", "Page.crash"]);
/** Commands that bring a crashed renderer back. */
const CRASH_RECOVERY_METHODS = new Set(["Page.navigate", "Page.reload", "Page.crash"]);
/** Page.enable stalls while a dialog this session never saw is open; fail fast instead. */
const PAGE_ATTACH_TIMEOUT_MS = 5_000;
/** How long click keeps retrying a covered/disabled/hidden element. */
const DEFAULT_ACTION_TIMEOUT_MS = 5_000;
const ACTION_RETRY_MS = 100;
const EVALUATE_TIMEOUT_SLACK_MS = 500;
const ISOLATED_WORLD_NAME = "gordian-query";

export interface NavigationResult {
  /** HTTP status of the document response (0 when not applicable, e.g. about:blank). */
  status: number;
  url: string;
}

export interface ClickOptions {
  clickCount?: number;
  button?: "left" | "right" | "middle";
  /** Retry budget while the element is covered, disabled or hidden. */
  timeoutMs?: number;
  /** Skip the actionability checks. */
  force?: boolean;
}

export interface GordianPageOptions {
  cdp: WebSocketCdpClient;
  sessionId: string;
  targetId: string;
  browserContextId: string;
  label: string;
  /** @deprecated Downloads are saved by the desktop app; see waitForDownload({ saveAs }). */
  downloadDir?: string;
  permissionEngine?: PermissionPolicyEngine;
  stealth?: StealthProfile | false;
  /** Control-API access for dialogs/downloads/file choosers handled by the desktop app. */
  bridge?: PageControlBridge;
}

export interface SnapshotOptions {
  scope?: "viewport" | "full_page" | "subtree";
  root?: string;
  includeSemanticText?: boolean;
}

export interface SelectOptionInput {
  value?: string;
  label?: string;
  index?: number;
}

export interface ScreenshotOptions {
  path?: string;
  fullPage?: boolean;
  format?: "png" | "jpeg" | "webp";
}

export interface DownloadResult {
  guid: string;
  url: string;
  suggestedFilename: string;
  filePath: string;
  saveAs(destPath: string): Promise<string>;
}

export interface FileChooserHandle {
  mode: string;
  backendNodeId?: number;
  setFiles(files: string | readonly string[]): Promise<void>;
  /** Closes the chooser without selecting files. */
  cancel?(): Promise<void>;
}

export interface PageFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  saveAs?: string;
}

export interface PageFetchResult {
  ok: boolean;
  status: number;
  statusText: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface PersistedRefEntry {
  ref: string;
  axNodeId: string;
  backendDOMNodeId?: number;
  frameId?: string;
  role: string;
  name: string;
}

export interface WaitForSelectorOptions {
  timeoutMs?: number;
  /** attached/detached: present in the DOM or not; visible/hidden: rendered or not (or absent). */
  state?: "attached" | "detached" | "visible" | "hidden";
}

interface FrameTreeNode {
  frame: { id: string; parentId?: string; url: string };
  childFrames?: FrameTreeNode[];
}

interface FrameSessionEntry {
  frameId: string;
  parentId?: string;
  cdpSessionId: string;
  sessionRootFrameId: string;
  isOopif: boolean;
}

interface TargetInfoEntry {
  targetId: string;
  type: string;
  parentFrameId?: string;
  url?: string;
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ResolvedElement {
  backendDOMNodeId: number;
  objectId: string;
  cdpSessionId: string;
  frameId?: string;
}

interface ElementCoordinates {
  box: BoundingBox;
  viewportPoint: { x: number; y: number };
  dispatchSessionId: string;
  dispatchPoint: { x: number; y: number };
}

/**
 * High-level EGO-parity Page controller built strictly on standard CDP over WebSocket.
 * Never calls `Runtime.enable` on the main world so anti-bot Runtime probes stay blind.
 */
/** How long an in-flight command may still complete after a dialog opens before it is failed. */
const DIALOG_INTERRUPT_GRACE_MS = 250;

export class GordianPage {
  readonly cdp: WebSocketCdpClient;
  readonly targetId: string;
  readonly browserContextId: string;
  readonly label: string;

  private readonly permissionEngine: PermissionPolicyEngine;
  private readonly stealth: StealthProfile | false;
  private readonly snapshotBuilder = new AccessibilitySnapshotBuilder();
  private lastSnapshot: AccessibilitySnapshot | undefined;
  private pendingDialog: DialogInfo | undefined;
  private dialogSessionId: string | undefined;
  private initialized = false;
  private mainFrameId: string | undefined;
  private focusedSessionId: string | undefined;
  private focusedElement: ResolvedElement | undefined;
  private readonly frameMap = new Map<string, FrameSessionEntry>();
  private readonly oopifSessions = new Map<string, { targetId: string; sessionId: string }>();
  /** frameId -> isolated-world context used to run selector queries in same-process child frames. */
  private readonly frameContexts = new Map<string, number>();
  private readonly bridge: PageControlBridge | undefined;
  private currentSessionId: string;
  private attachedGeneration: number;
  private reattaching: Promise<void> | undefined;
  private listenersInstalled = false;
  private crashed = false;
  private closed = false;
  /** Rejecters of in-flight commands, fired when a dialog opens or the renderer crashes. */
  private readonly interrupters = new Set<(err: Error) => void>();

  readonly mouse: {
    click: (x: number, y: number, options?: { clickCount?: number; button?: "left" | "right" | "middle" }) => Promise<void>;
    move: (x: number, y: number) => Promise<void>;
    down: (x: number, y: number, button?: "left" | "right" | "middle") => Promise<void>;
    up: (x: number, y: number, button?: "left" | "right" | "middle") => Promise<void>;
    wheel: (deltaX: number, deltaY: number, x?: number, y?: number) => Promise<void>;
  };

  readonly keyboard: {
    down: (key: string) => Promise<void>;
    up: (key: string) => Promise<void>;
    press: (key: string) => Promise<void>;
    type: (text: string) => Promise<void>;
    insertText: (text: string) => Promise<void>;
    paste: (text: string) => Promise<void>;
  };

  constructor(options: GordianPageOptions) {
    this.cdp = options.cdp;
    this.currentSessionId = options.sessionId;
    this.attachedGeneration = options.cdp.generation;
    this.bridge = options.bridge;
    this.targetId = options.targetId;
    this.browserContextId = options.browserContextId;
    this.label = options.label;
    this.permissionEngine = options.permissionEngine ?? new PermissionPolicyEngine();
    this.stealth = options.stealth === undefined ? DEFAULT_STEALTH_PROFILE : options.stealth;

    this.mouse = {
      click: async (x, y, opts) => {
        const button = opts?.button ?? "left";
        const clickCount = opts?.clickCount ?? 1;
        await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        for (let i = 1; i <= clickCount; i += 1) {
          await this.send("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x,
            y,
            button,
            clickCount: i
          });
          await this.send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x,
            y,
            button,
            clickCount: i
          });
        }
      },
      move: async (x, y) => {
        await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      },
      down: async (x, y, button = "left") => {
        await this.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x,
          y,
          button,
          clickCount: 1
        });
      },
      up: async (x, y, button = "left") => {
        await this.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x,
          y,
          button,
          clickCount: 1
        });
      },
      wheel: async (deltaX, deltaY, x = 200, y = 200) => {
        await this.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x,
          y,
          deltaX,
          deltaY
        });
      }
    };

    this.keyboard = {
      down: async (key) => {
        const def = resolveKeyInput(key);
        await this.sendToFocused("Input.dispatchKeyEvent", {
          type: "keyDown",
          key: def.key,
          code: def.code,
          windowsVirtualKeyCode: def.keyCode
        });
      },
      up: async (key) => {
        const def = resolveKeyInput(key);
        await this.sendToFocused("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: def.key,
          code: def.code,
          windowsVirtualKeyCode: def.keyCode
        });
      },
      press: async (key) => {
        await this.dispatchKeyChord(key);
      },
      type: async (text) => {
        const sessionId = await this.resolveFocusedSessionId();
        for (const ch of text) {
          const def = ch === "\n" || ch === "\r" ? KEY_MAP.Enter! : resolveKeyInput(ch);
          await this.dispatchSingleKey(def, 0, sessionId);
        }
      },
      insertText: async (text) => {
        await this.sendToFocused("Input.insertText", { text });
      },
      paste: async (text) => {
        await this.dispatchPasteText(text);
      }
    };
  }

  /** CDP session of the page; changes when the page re-attaches after a dropped connection. */
  get sessionId(): string {
    return this.currentSessionId;
  }

  get isCrashed(): boolean {
    return this.crashed;
  }

  get pendingDialogInfo(): DialogInfo | undefined {
    return this.pendingDialog;
  }

  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }
    this.installListeners();
    // Enable Page/DOM/Accessibility ONLY — intentionally omit Runtime.enable for stealth.
    try {
      await this.send("Page.enable", undefined, { timeoutMs: PAGE_ATTACH_TIMEOUT_MS });
    } catch (err) {
      throw await this.explainStalledAttach(err);
    }
    await this.send("DOM.enable");
    await this.send("Accessibility.enable");

    if (this.stealth !== false) {
      await applyCdpStealth(this.cdp, this.stealth, this.sessionId);
    }
    this.initialized = true;
  }

  /** A stalled Page.enable almost always means a dialog this session never saw is open. */
  private async explainStalledAttach(err: unknown): Promise<Error> {
    if (!(err instanceof Error) || !err.message.startsWith("CDP timeout") || !this.bridge) {
      return err instanceof Error ? err : new Error(String(err));
    }
    const [dialog] = await listTabApprovals(this.bridge, "dialog");
    if (dialog) {
      return new DialogOpenError(dialogFromApproval(dialog));
    }
    return new Error(
      `Page ${this.label} is not responding (a dialog or a busy script may be blocking it): ${err.message}`
    );
  }

  private isOwnSession(sid: string | undefined): boolean {
    if (sid === this.currentSessionId) return true;
    for (const entry of this.oopifSessions.values()) {
      if (entry.sessionId === sid) return true;
    }
    return false;
  }

  private interruptAll(err: Error): void {
    for (const interrupt of [...this.interrupters]) {
      interrupt(err);
    }
  }

  private installListeners(): void {
    if (this.listenersInstalled) {
      return;
    }
    this.listenersInstalled = true;
    this.cdp.on("Page.javascriptDialogOpening", (params, sid) => {
      if (!this.isOwnSession(sid)) return;
      const info: DialogInfo = {
        type: String(params.type ?? "alert"),
        message: String(params.message ?? ""),
        url: String(params.url ?? "")
      };
      if (typeof params.defaultPrompt === "string") {
        info.defaultPrompt = params.defaultPrompt;
      }
      this.pendingDialog = info;
      this.dialogSessionId = sid;
      // The command that triggered the dialog may already have finished in the renderer, with its
      // reply queued behind this event; only commands still blocked after a short grace are failed.
      setTimeout(() => {
        if (this.pendingDialog === info) {
          this.interruptAll(new DialogOpenError(info));
        }
      }, DIALOG_INTERRUPT_GRACE_MS);
    });
    this.cdp.on("Page.javascriptDialogClosed", (_params, sid) => {
      if (this.isOwnSession(sid)) {
        this.pendingDialog = undefined;
        this.dialogSessionId = undefined;
      }
    });
    this.cdp.on("Inspector.targetCrashed", (_params, sid) => {
      if (sid !== this.currentSessionId) return;
      this.crashed = true;
      this.pendingDialog = undefined;
      this.interruptAll(new PageCrashedError(this.label));
    });
    this.cdp.on("Inspector.targetReloadedAfterCrash", (_params, sid) => {
      if (sid === this.currentSessionId) this.crashed = false;
    });
    this.cdp.on("Target.detachedFromTarget", (params) => {
      const sid = params.sessionId as string | undefined;
      if (sid === this.currentSessionId) {
        this.closed = true;
        this.interruptAll(new PageClosedError(this.label));
        return;
      }
      this.forgetOopifSession(sid);
    });
  }

  /** Drops a detached iframe session so lookups never target it again. */
  private forgetOopifSession(sid: string | undefined): void {
    for (const [targetId, entry] of this.oopifSessions) {
      if (entry.sessionId !== sid) continue;
      this.oopifSessions.delete(targetId);
      for (const [frameId, frame] of this.frameMap) {
        if (frame.cdpSessionId === sid) this.frameMap.delete(frameId);
      }
      if (this.focusedSessionId === sid) {
        this.focusedSessionId = undefined;
        this.focusedElement = undefined;
      }
    }
  }

  /**
   * After the browser WebSocket reconnects every old session id is gone; re-attach to the same
   * target under a fresh session (or report the page closed) instead of failing with
   * "Session with given id not found".
   */
  private async ensureAttached(): Promise<void> {
    if (this.closed) {
      throw new PageClosedError(this.label);
    }
    if (!this.cdp.isConnected) {
      await this.cdp.connect();
    }
    if (this.cdp.generation === this.attachedGeneration) {
      return;
    }
    this.reattaching ??= this.reattach().finally(() => {
      this.reattaching = undefined;
    });
    await this.reattaching;
  }

  private async reattach(): Promise<void> {
    let sessionId: string;
    try {
      ({ sessionId } = await this.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: this.targetId,
        flatten: true
      }));
    } catch (err) {
      this.closed = true;
      throw new PageClosedError(this.label, `could not re-attach after reconnecting (${(err as Error).message})`);
    }
    this.currentSessionId = sessionId;
    this.attachedGeneration = this.cdp.generation;
    this.oopifSessions.clear();
    this.resetFrameState();
    this.pendingDialog = undefined;
    this.crashed = false;
    this.initialized = false;
    await this.init();
  }

  async send<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options: CdpSendOptions = {}
  ): Promise<TResult> {
    return this.dispatch<TResult>(undefined, method, params, options);
  }

  private async sendToSession<TResult = unknown>(
    sessionId: string,
    method: string,
    params?: Record<string, unknown>
  ): Promise<TResult> {
    return this.dispatch<TResult>(sessionId, method, params);
  }

  /**
   * Every page command goes through here so a JS dialog or renderer crash fails it immediately
   * with a typed error instead of letting it sit until the CDP timeout.
   */
  private async dispatch<TResult>(
    sessionId: string | undefined,
    method: string,
    params: Record<string, unknown> | undefined,
    options: CdpSendOptions = {}
  ): Promise<TResult> {
    await this.ensureAttached();
    if (this.crashed && !CRASH_RECOVERY_METHODS.has(method)) {
      throw new PageCrashedError(this.label);
    }
    if (this.pendingDialog && !DIALOG_SAFE_METHODS.has(method) && (await this.isDialogStillOpen())) {
      throw new DialogOpenError(this.pendingDialog);
    }
    const op = this.cdp.send<TResult>(method, params, sessionId ?? this.currentSessionId, options);
    if (DIALOG_SAFE_METHODS.has(method)) {
      return op.catch((err: unknown) => {
        throw this.translateCdpError(err);
      });
    }
    return this.interruptible(op);
  }

  /** Races `op` against dialogs/crashes/closure of this page. */
  private interruptible<T>(op: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const interrupt = (err: Error): void => reject(err);
      this.interrupters.add(interrupt);
      op.then(resolve, (err: unknown) => reject(this.translateCdpError(err))).finally(() =>
        this.interrupters.delete(interrupt)
      );
    });
  }

  private translateCdpError(err: unknown): Error {
    const error = err instanceof Error ? err : new Error(String(err));
    if (this.crashed || /the tab crashed/.test(error.message)) return new PageCrashedError(this.label);
    if (this.closed || /the tab was closed/.test(error.message)) return new PageClosedError(this.label);
    return error;
  }

  private async sendToFocused<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>
  ): Promise<TResult> {
    const sessionId = await this.resolveFocusedSessionId();
    return this.dispatch<TResult>(sessionId, method, params);
  }

  private async resolveFocusedSessionId(): Promise<string> {
    if (this.focusedSessionId) {
      return this.focusedSessionId;
    }
    if (this.frameMap.size === 0) {
      await this.refreshFrameMap().catch(rethrowFatalPageError);
    }
    if (this.oopifSessions.size === 0) {
      return this.sessionId;
    }

    // Walk activeElement across nested/cross-origin iframes without requiring OS window activation.
    let currentSessionId = this.sessionId;
    const visited = new Set<string>();
    while (!visited.has(currentSessionId)) {
      visited.add(currentSessionId);
      const activeEval = await this.sendToSession<{
        result?: { objectId?: string };
      }>(currentSessionId, "Runtime.evaluate", {
        expression: `(() => {
          let active = document.activeElement;
          while (active) {
            if (active.shadowRoot && active.shadowRoot.activeElement) {
              active = active.shadowRoot.activeElement;
              continue;
            }
            try {
              if (active.tagName === "IFRAME" && active.contentDocument && active.contentDocument.activeElement) {
                active = active.contentDocument.activeElement;
                continue;
              }
            } catch {}
            break;
          }
          return active && active.tagName === "IFRAME" ? active : null;
        })()`,
        returnByValue: false
      }).catch(rethrowFatalPageError);

      const iframeObjectId = activeEval?.result?.objectId;
      if (!iframeObjectId) {
        break;
      }

      const described = await this.sendToSession<{
        node?: { backendNodeId?: number };
      }>(currentSessionId, "DOM.describeNode", { objectId: iframeObjectId }).catch(rethrowFatalPageError);
      const ownerBackendId = described?.node?.backendNodeId;
      if (ownerBackendId === undefined) {
        break;
      }

      let matchedSessionId: string | undefined;
      for (const entry of this.oopifSessions.values()) {
        try {
          const owner = await this.sendToSession<{ backendNodeId?: number }>(
            currentSessionId,
            "DOM.getFrameOwner",
            { frameId: entry.targetId }
          );
          if (owner.backendNodeId === ownerBackendId) {
            matchedSessionId = entry.sessionId;
            break;
          }
        } catch (err) {
          rethrowFatalPageError(err);
          // Non-child OOPIFs ignore getFrameOwner errors on this parent session.
        }
      }
      if (!matchedSessionId) {
        break;
      }
      currentSessionId = matchedSessionId;
    }

    if (currentSessionId !== this.sessionId) {
      this.focusedSessionId = currentSessionId;
    }
    return currentSessionId;
  }

  /** Called after cross-document navigation: every frame, iframe session and context is new. */
  private resetFrameState(): void {
    this.lastSnapshot = undefined;
    this.mainFrameId = undefined;
    this.focusedSessionId = undefined;
    this.focusedElement = undefined;
    this.frameMap.clear();
    this.frameContexts.clear();
    for (const entry of this.oopifSessions.values()) {
      this.cdp.send("Target.detachFromTarget", { sessionId: entry.sessionId }).catch((err: unknown) => {
        // The iframe target usually died with the navigation; nothing is left to clean up.
        if (!/not found|No session/i.test((err as Error).message)) warn("Could not detach iframe session", err);
      });
    }
    this.oopifSessions.clear();
  }

  async cdpCommand<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>
  ): Promise<TResult> {
    return this.send<TResult>(method, params);
  }

  async goto(
    url: string,
    options: { timeoutMs?: number; waitUntil?: "load" | "domcontentloaded" } = {}
  ): Promise<NavigationResult> {
    await this.init();
    await this.applyPermissionsForUrl(url);

    const timeoutMs = resolveTimeoutMs(options.timeoutMs, DEFAULT_NAVIGATION_TIMEOUT_MS);
    const waitEvent =
      options.waitUntil === "domcontentloaded"
        ? "Page.domContentEventFired"
        : "Page.loadEventFired";

    return this.runNavigation(waitEvent, timeoutMs, `loading ${url}`, async () => {
      const nav = await this.send<{ errorText?: string; loaderId?: string }>(
        "Page.navigate",
        { url },
        { timeoutMs }
      );
      if (nav.errorText) {
        throw new Error(`Navigation failed for ${url}: ${nav.errorText}`);
      }
      // No loaderId: same-document (hash/history) navigation; no load event will follow.
      return nav.loaderId === undefined ? "same-document" : "document";
    });
  }

  async reload(timeoutMs?: number): Promise<NavigationResult> {
    const budget = resolveTimeoutMs(timeoutMs, DEFAULT_NAVIGATION_TIMEOUT_MS);
    return this.runNavigation("Page.loadEventFired", budget, "reloading", async () => {
      await this.send("Page.reload", undefined, { timeoutMs: budget });
      return "document";
    });
  }

  /**
   * Arms the completion waits before triggering navigation (so a fast load is not missed),
   * bounds the whole thing by `timeoutMs`, stops the load on timeout, and never leaves an
   * unhandled rejection behind. A dialog or crash during loading fails it immediately.
   */
  private async runNavigation(
    waitEvent: string,
    timeoutMs: number,
    what: string,
    trigger: () => Promise<"document" | "same-document">
  ): Promise<NavigationResult> {
    const deadline = Date.now() + timeoutMs;
    const abort = new AbortController();
    const forSession = (_params: unknown, sid?: string): boolean => sid === this.currentSessionId;
    const waitOpts = { sessionId: this.currentSessionId, signal: abort.signal };
    // Settle both waits into values now: only the one matching the navigation kind is awaited,
    // and the other must not surface later as an unhandled rejection.
    const outcome = (wait: Promise<unknown>): Promise<Error | undefined> =>
      wait.then(
        () => undefined,
        (err: unknown) => (err instanceof Error ? err : new Error(String(err)))
      );
    const loaded = outcome(this.cdp.waitForEvent(waitEvent, forSession, timeoutMs, waitOpts));
    const inDocument = outcome(
      this.cdp.waitForEvent("Page.navigatedWithinDocument", forSession, timeoutMs, waitOpts)
    );
    this.crashed = false;
    try {
      const kind = await trigger();
      const failure = await this.interruptible(kind === "document" ? loaded : inDocument);
      if (failure) throw failure;
    } catch (err) {
      const timedOut = Date.now() >= deadline || (err instanceof Error && /^(CDP timeout|Timed out)/.test(err.message));
      if (!timedOut) throw err;
      await this.send("Page.stopLoading").catch((stopErr: unknown) => warn("Could not stop the stalled load", stopErr));
      throw new Error(`Timed out after ${timeoutMs}ms ${what} (page did not finish loading).`);
    } finally {
      abort.abort();
    }
    this.resetFrameState();
    return this.evaluate<NavigationResult>(() => {
      const entry = performance.getEntriesByType("navigation")[0] as
        | (PerformanceEntry & { responseStatus?: number })
        | undefined;
      return { status: entry?.responseStatus ?? 0, url: location.href };
    });
  }

  async url(): Promise<string> {
    return this.evaluate<string>(() => window.location.href);
  }

  async title(): Promise<string> {
    return this.evaluate<string>(() => document.title);
  }

  async info(): Promise<{
    label: string;
    targetId: string;
    browserContextId: string;
    url: string;
    title: string;
    dialog?: DialogInfo;
  }> {
    const [url, title] = await Promise.all([this.url(), this.title()]);
    const out: {
      label: string;
      targetId: string;
      browserContextId: string;
      url: string;
      title: string;
      dialog?: DialogInfo;
    } = {
      label: this.label,
      targetId: this.targetId,
      browserContextId: this.browserContextId,
      url,
      title
    };
    if (this.pendingDialog) {
      out.dialog = this.pendingDialog;
    }
    return out;
  }

  async back(): Promise<void> {
    const hist = await this.send<{ currentIndex: number; entries: Array<{ id: number }> }>(
      "Page.getNavigationHistory"
    );
    const prev = hist.entries[hist.currentIndex - 1];
    if (!prev) {
      throw new Error("No previous entry in page navigation history.");
    }
    await this.send("Page.navigateToHistoryEntry", { entryId: prev.id });
    await this.waitForLoadState("domcontentloaded");
    this.resetFrameState();
  }

  async forward(): Promise<void> {
    const hist = await this.send<{ currentIndex: number; entries: Array<{ id: number }> }>(
      "Page.getNavigationHistory"
    );
    const next = hist.entries[hist.currentIndex + 1];
    if (!next) {
      throw new Error("No forward entry in page navigation history.");
    }
    await this.send("Page.navigateToHistoryEntry", { entryId: next.id });
    await this.waitForLoadState("domcontentloaded");
    this.resetFrameState();
  }

  async text(target?: string): Promise<string> {
    if (!target) {
      return this.evaluate<string>(() => (document.body?.innerText ?? "").trim());
    }
    const el = await this.resolveTarget(target);
    const res = await this.sendToSession<{ result?: { value?: string } }>(
      el.cdpSessionId,
      "Runtime.callFunctionOn",
      {
        objectId: el.objectId,
        returnByValue: true,
        functionDeclaration: `function() { return (this.innerText || this.textContent || "").trim(); }`
      }
    );
    return res.result?.value ?? "";
  }

  async waitForTimeout(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  async waitForLoadState(
    state: "load" | "domcontentloaded" | "complete" = "load",
    timeoutMs = 15_000
  ): Promise<void> {
    const targetStates =
      state === "domcontentloaded" ? ["interactive", "complete"] : ["complete"];
    await this.waitForFunction(
      (states: string[]) => states.includes(document.readyState),
      targetStates,
      { timeoutMs }
    );
  }

  async waitForURL(
    matcher: string | RegExp | ((currentUrl: string) => boolean),
    timeoutMs = 15_000
  ): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const current = await this.url();
      const matched =
        typeof matcher === "string"
          ? current.includes(matcher)
          : matcher instanceof RegExp
            ? matcher.test(current)
            : matcher(current);
      if (matched) {
        return current;
      }
      await this.waitForTimeout(50);
    }
    throw new Error(`Timed out (${timeoutMs}ms) waiting for URL match`);
  }

  async waitForSelector(
    selector: string,
    optionsOrTimeout: number | WaitForSelectorOptions = 15_000
  ): Promise<void> {
    const timeoutMs =
      typeof optionsOrTimeout === "number"
        ? optionsOrTimeout
        : (optionsOrTimeout.timeoutMs ?? 15_000);
    const state =
      typeof optionsOrTimeout === "number" ? "attached" : (optionsOrTimeout.state ?? "attached");
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const el = await this.tryResolveTarget(selector);
      if (!el) {
        if (state === "detached" || state === "hidden") return;
      } else if (state === "attached") {
        return;
      } else if (state !== "detached") {
        const visible = await this.isElementVisible(el);
        if (visible === (state === "visible")) return;
      }
      await this.waitForTimeout(50);
    }
    throw new Error(`Timed out (${timeoutMs}ms) waiting for selector (${state}): ${selector}`);
  }

  /** Resolves a target, or undefined when nothing (or only a detached node) matches. */
  private async tryResolveTarget(selector: string): Promise<ResolvedElement | undefined> {
    try {
      return await this.resolveTarget(selector);
    } catch (err) {
      if (err instanceof Error && /^(No element matched|Snapshot ref .* is detached)/.test(err.message)) {
        return undefined;
      }
      throw err;
    }
  }

  private async isElementVisible(el: ResolvedElement): Promise<boolean> {
    const vis = await this.sendToSession<{ result?: { value?: boolean } }>(el.cdpSessionId, "Runtime.callFunctionOn", {
      objectId: el.objectId,
      returnByValue: true,
      functionDeclaration: `function() {
        if (!this.isConnected) return false;
        const style = window.getComputedStyle(this);
        const r = this.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && (r.width > 0 || r.height > 0);
      }`
    });
    return vis.result?.value === true;
  }

  async waitForFunction<TArg = unknown>(
    fn: ((arg: TArg) => unknown) | string,
    arg?: TArg,
    options: { timeoutMs?: number; pollMs?: number } = {}
  ): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 15_000;
    const pollMs = options.pollMs ?? 50;
    const deadline = Date.now() + timeoutMs;
    const timedOut = (): Error => new Error(`Timed out (${timeoutMs}ms) waiting for predicate`);

    while (Date.now() < deadline) {
      let ok: unknown;
      try {
        ok = await this.evaluate<unknown>(fn as (a: unknown) => unknown, arg, {
          timeoutMs: Math.max(1, deadline - Date.now())
        });
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Timed out")) throw timedOut();
        throw err;
      }
      if (ok) {
        return;
      }
      await this.waitForTimeout(pollMs);
    }
    throw timedOut();
  }

  /**
   * Capture an accessibility tree `@ref` snapshot across the main frame and child iframes (including OOPIFs).
   */
  async snapshot(options: SnapshotOptions = {}): Promise<AccessibilitySnapshot> {
    await this.init();
    await this.refreshFrameMap();
    const mainFrameId = this.mainFrameId!;

    let rootFrameId = mainFrameId;
    let rootAxNodeId: string | undefined;

    if (options.scope === "subtree" && options.root) {
      const refNode = this.lastSnapshot?.resolveRef(options.root);
      if (refNode) {
        if (refNode.role === "Iframe" && refNode.backendDOMNodeId !== undefined) {
          const parentSessionId = refNode.frameId
            ? (this.frameMap.get(refNode.frameId)?.cdpSessionId ?? this.sessionId)
            : this.sessionId;
          const childFrameId = await this.resolveIframeFrameId(
            refNode.backendDOMNodeId,
            parentSessionId
          );
          if (childFrameId) {
            rootFrameId = childFrameId;
          }
        } else {
          rootAxNodeId = refNode.axNodeId;
          if (refNode.frameId) {
            rootFrameId = refNode.frameId;
          }
        }
      }
    }

    const combinedNodes: RawAxNode[] = [];
    if (options.scope === "subtree") {
      const frameSessionId = this.frameMap.get(rootFrameId)?.cdpSessionId ?? this.sessionId;
      const res = await this.sendToSession<{ nodes: RawAxNode[] }>(
        frameSessionId,
        "Accessibility.getFullAXTree",
        { frameId: rootFrameId }
      );
      for (const n of res.nodes) {
        combinedNodes.push({ ...n, frameId: n.frameId ?? rootFrameId });
      }
    } else {
      const mainRes = await this.send<{ nodes: RawAxNode[] }>("Accessibility.getFullAXTree", {
        frameId: mainFrameId
      });
      const mainNodes = mainRes.nodes.map((n) => ({
        ...n,
        frameId: n.frameId ?? mainFrameId
      }));
      combinedNodes.push(...mainNodes);

      const iframeByOwnerKey = new Map<string, RawAxNode>();
      const registerIframes = (nodes: RawAxNode[], cdpSessionId: string): void => {
        for (const n of nodes) {
          if (n.role?.value === "Iframe" && n.backendDOMNodeId !== undefined) {
            iframeByOwnerKey.set(`${cdpSessionId}:${n.backendDOMNodeId}`, n);
          }
        }
      };
      registerIframes(mainNodes, this.sessionId);

      const fallbackIframeParent = mainNodes.find((n) => n.role?.value === "Iframe");
      for (const entry of this.frameMap.values()) {
        if (entry.frameId === mainFrameId) {
          continue;
        }
        try {
          const childRes = await this.sendToSession<{ nodes: RawAxNode[] }>(
            entry.cdpSessionId,
            "Accessibility.getFullAXTree",
            { frameId: entry.frameId }
          );
          const prefixed = prefixAxSubtree(childRes.nodes, entry.frameId);
          registerIframes(prefixed, entry.cdpSessionId);
          if (prefixed.length > 0) {
            const parentAx = await this.findParentIframeAxNode(
              entry,
              iframeByOwnerKey,
              fallbackIframeParent
            );
            if (parentAx) {
              parentAx.childIds = [...(parentAx.childIds ?? []), prefixed[0]!.nodeId];
            }
          }
          combinedNodes.push(...prefixed);
        } catch (err) {
          rethrowFatalPageError(err);
          // Cross-origin or detached transient frames may skip without aborting snapshot.
        }
      }
    }

    const buildOpts: {
      includeSemanticText?: boolean;
      rootAxNodeId?: string;
      offscreenBackendIds?: ReadonlySet<number>;
    } = {};
    if (options.scope === "viewport") {
      buildOpts.offscreenBackendIds = await this.collectOffscreenNodes();
    }
    if (options.includeSemanticText !== undefined) {
      buildOpts.includeSemanticText = options.includeSemanticText;
    }
    if (rootAxNodeId !== undefined) {
      buildOpts.rootAxNodeId = rootAxNodeId;
    }

    const built = this.snapshotBuilder.build(combinedNodes, buildOpts);
    this.lastSnapshot = built;
    return built;
  }

  /**
   * Main-document nodes whose layout box lies entirely outside the visual viewport. One
   * DOMSnapshot call gives every layout box; nodes without a box (text runs, display:contents)
   * are left in, and child-frame documents are judged by their iframe element.
   */
  private async collectOffscreenNodes(): Promise<Set<number>> {
    const [snap, metrics] = await Promise.all([
      this.send<{
        documents: Array<{
          nodes: { backendNodeId?: number[] };
          layout: { nodeIndex: number[]; bounds: number[][] };
        }>;
      }>("DOMSnapshot.captureSnapshot", { computedStyles: [] }),
      this.send<{ cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number } }>(
        "Page.getLayoutMetrics"
      )
    ]);
    const vp = metrics.cssVisualViewport;
    const offscreen = new Set<number>();
    const mainDoc = snap.documents[0];
    if (!mainDoc) return offscreen;
    const backendIds = mainDoc.nodes.backendNodeId ?? [];
    mainDoc.layout.nodeIndex.forEach((nodeIdx, i) => {
      const [x = 0, y = 0, w = 0, h = 0] = mainDoc.layout.bounds[i] ?? [];
      const outside =
        x + w < vp.pageX || x > vp.pageX + vp.clientWidth || y + h < vp.pageY || y > vp.pageY + vp.clientHeight;
      const backendId = backendIds[nodeIdx];
      if (outside && backendId !== undefined) offscreen.add(backendId);
    });
    return offscreen;
  }

  async boundingBox(target: string): Promise<BoundingBox | null> {
    try {
      const el = await this.resolveTarget(target);
      const coords = await this.computeElementCoordinates(el);
      return coords.box;
    } catch (err) {
      rethrowFatalPageError(err);
      return null;
    }
  }

  /**
   * Clicks once the element is attached, visible, enabled and actually receives the pointer at
   * its center; retries until `timeoutMs`, then names what is in the way.
   */
  async click(target: string, options: ClickOptions = {}): Promise<void> {
    const deadline = Date.now() + resolveTimeoutMs(options.timeoutMs, DEFAULT_ACTION_TIMEOUT_MS);
    for (;;) {
      const el = await this.resolveTarget(target);
      const coords = await this.scrollAndGetCoordinates(el);
      const problem = options.force ? null : await this.findClickBlocker(el);
      if (!problem) {
        await this.dispatchMouseClickOnSession(
          coords.dispatchSessionId,
          coords.dispatchPoint.x,
          coords.dispatchPoint.y,
          options
        );
        this.focusedSessionId = el.cdpSessionId;
        this.focusedElement = el;
        return;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Cannot click ${target}: ${problem}.`);
      }
      await this.waitForTimeout(ACTION_RETRY_MS);
    }
  }

  /** Null when clickable, else a short reason ("it is covered by <div#overlay>"). */
  private async findClickBlocker(el: ResolvedElement): Promise<string | null> {
    const res = await this.sendToSession<{ result?: { value?: string | null } }>(
      el.cdpSessionId,
      "Runtime.callFunctionOn",
      { objectId: el.objectId, returnByValue: true, functionDeclaration: CLICK_BLOCKER_FN }
    );
    const reason = res.result?.value;
    return typeof reason === "string" ? reason : null;
  }

  async dblclick(target: string): Promise<void> {
    await this.click(target, { clickCount: 2 });
  }

  async hover(target: string): Promise<void> {
    const el = await this.resolveTarget(target);
    const coords = await this.scrollAndGetCoordinates(el);
    await this.sendToSession(coords.dispatchSessionId, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: coords.dispatchPoint.x,
      y: coords.dispatchPoint.y
    });
  }

  async scroll(deltaX: number, deltaY: number, target?: string): Promise<void> {
    if (target) {
      const el = await this.resolveTarget(target);
      const coords = await this.scrollAndGetCoordinates(el);
      await this.sendToSession(coords.dispatchSessionId, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: coords.dispatchPoint.x,
        y: coords.dispatchPoint.y,
        deltaX,
        deltaY
      });
      return;
    }
    await this.evaluate(
      ([dx, dy]: [number, number]) => window.scrollBy(dx, dy),
      [deltaX, deltaY]
    );
  }

  async focus(target: string): Promise<void> {
    const el = await this.resolveTarget(target);
    await this.focusElement(el);
  }

  async press(key: string, target?: string): Promise<void> {
    if (target) {
      await this.focus(target);
    }
    await this.keyboard.press(key);
  }

  async type(target: string, text: string): Promise<void> {
    const el = await this.resolveTarget(target);
    await this.scrollElementAndAncestorsIntoView(el);
    await this.focusElement(el);
    await this.keyboard.type(text);
  }

  async fill(target: string, value: string): Promise<void> {
    const el = await this.resolveTarget(target);
    const rejected = await this.callOnElement<string | null>(el, FILL_REJECT_FN);
    if (typeof rejected === "string") {
      throw new Error(`Cannot fill ${target}: ${rejected}`);
    }
    await this.scrollElementAndAncestorsIntoView(el);
    await this.focusElement(el);

    const inspectRes = await this.sendToSession<{
      result?: { value?: { isSingleCharInput?: boolean; hasValue?: boolean } };
    }>(el.cdpSessionId, "Runtime.callFunctionOn", {
      objectId: el.objectId,
      returnByValue: true,
      functionDeclaration: `function() {
        const isSingleCharInput = this instanceof HTMLInputElement && this.maxLength === 1;
        const hasValue = typeof this.value === "string" && this.value.length > 0;
        return { isSingleCharInput, hasValue };
      }`
    }).catch(rethrowFatalPageError);

    const meta = inspectRes?.result?.value;
    if (meta?.isSingleCharInput && value.length > 0) {
      if (meta.hasValue) {
        await this.sendToSession(el.cdpSessionId, "Runtime.callFunctionOn", {
          objectId: el.objectId,
          functionDeclaration: `function() {
            if (typeof this.select === "function") {
              this.select();
            } else {
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
              if (setter) setter.call(this, "");
              else this.value = "";
            }
          }`
        });
      }
      if (value.length === 1) {
        await this.dispatchSingleKey(resolveKeyInput(value), 0, el.cdpSessionId);
      } else {
        await this.dispatchPasteText(value, el);
      }
      return;
    }

    await this.sendToSession(el.cdpSessionId, "Runtime.callFunctionOn", {
      objectId: el.objectId,
      functionDeclaration: `function(val) {
        if ("value" in this) {
          const proto = this instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (setter) setter.call(this, val);
          else this.value = val;
        } else if (this.isContentEditable) {
          this.textContent = val;
        }
        let inputEvt;
        try {
          inputEvt = new InputEvent("input", {
            bubbles: true,
            cancelable: true,
            inputType: val === "" ? "deleteContentBackward" : "insertText",
            data: val === "" ? null : val
          });
        } catch {
          inputEvt = new Event("input", { bubbles: true });
        }
        this.dispatchEvent(inputEvt);
        let active = document.activeElement;
        while (active && active.shadowRoot && active.shadowRoot.activeElement) {
          active = active.shadowRoot.activeElement;
        }
        if (active === this) {
          this.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }`,
      arguments: [{ value }]
    });
  }

  async selectOption(
    target: string,
    option: string | SelectOptionInput | readonly (string | SelectOptionInput)[]
  ): Promise<string[]> {
    const el = await this.resolveTarget(target);
    const inputs = Array.isArray(option) ? option : [option];
    const normalized = inputs.map((item) =>
      typeof item === "string" ? { value: item, label: item } : item
    );

    const res = await this.callOnElement<{ selected?: string[]; error?: string }>(el, SELECT_OPTIONS_FN, [
      normalized
    ]);
    if (res?.error !== undefined || !res?.selected) {
      throw new Error(`Cannot select in ${target}: ${res?.error ?? "the page returned no result"}`);
    }
    return res.selected;
  }

  /** Checks a checkbox, radio button or switch by clicking it; no-op when already checked. */
  async check(target: string, options: ClickOptions = {}): Promise<void> {
    await this.setChecked(target, true, options);
  }

  /** Unchecks a checkbox or switch by clicking it; no-op when already unchecked. */
  async uncheck(target: string, options: ClickOptions = {}): Promise<void> {
    await this.setChecked(target, false, options);
  }

  /**
   * Clicks like a person would (so page handlers run), then confirms the state really changed;
   * a page that cancels the click or re-renders the old state is reported, not ignored.
   */
  private async setChecked(target: string, desired: boolean, options: ClickOptions): Promise<void> {
    const before = await this.readCheckState(target);
    if (before.checked === desired) {
      return;
    }
    if (!desired && before.kind === "radio") {
      throw new Error(`Cannot uncheck ${target}: ${before.element} is a radio button; check another option in its group.`);
    }
    await this.click(target, options);
    const deadline = Date.now() + CHECK_SETTLE_MS;
    let after = await this.readCheckState(target);
    while (after.checked !== desired && Date.now() < deadline) {
      await this.waitForTimeout(CHECK_POLL_MS);
      after = await this.readCheckState(target);
    }
    if (after.checked !== desired) {
      const verb = desired ? "check" : "uncheck";
      throw new Error(`Clicking ${target} did not ${verb} ${after.element}; it is still ${after.checked === "mixed" ? "partly checked" : desired ? "unchecked" : "checked"}.`);
    }
  }

  private async readCheckState(target: string): Promise<CheckState> {
    const el = await this.resolveTarget(target);
    const state = await this.callOnElement<CheckState | { error: string }>(el, READ_CHECK_STATE_FN);
    if (!state || "error" in state) {
      throw new Error(`Cannot check or uncheck ${target}: ${state?.error ?? "the page returned no result"}`);
    }
    return state;
  }

  /** Runs an in-page function with the element as `this` and returns its JSON value. */
  private async callOnElement<T>(el: ResolvedElement, fn: string, args: readonly unknown[] = []): Promise<T | undefined> {
    const res = await this.sendToSession<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(el.cdpSessionId, "Runtime.callFunctionOn", {
      objectId: el.objectId,
      returnByValue: true,
      functionDeclaration: fn,
      arguments: args.map((value) => ({ value }))
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "In-page call failed");
    }
    return res.result?.value;
  }

  async setInputFiles(target: string, files: string | readonly string[]): Promise<void> {
    const fileList = await resolveExistingFiles(Array.isArray(files) ? files : [files as string]);
    const el = await this.resolveTarget(target);

    // AX snapshots for <input type="file"> often point to the inner UA shadow button;
    // unwrap to the owning <input type="file"> element when present.
    const resolvedInput = await this.sendToSession<{ result?: { objectId?: string } }>(
      el.cdpSessionId,
      "Runtime.callFunctionOn",
      {
        objectId: el.objectId,
        returnByValue: false,
        functionDeclaration: `function() {
          if (this instanceof HTMLInputElement && this.type === "file") return this;
          const root = this.getRootNode && this.getRootNode();
          if (root && root.host instanceof HTMLInputElement && root.host.type === "file") {
            return root.host;
          }
          if (this.closest) {
            const up = this.closest("input[type='file']");
            if (up) return up;
          }
          if (this.querySelector) {
            const down = this.querySelector("input[type='file']");
            if (down) return down;
          }
          return this;
        }`
      }
    );

    let backendNodeId = el.backendDOMNodeId;
    if (resolvedInput.result?.objectId) {
      const described = await this.sendToSession<{ node: { backendNodeId: number } }>(
        el.cdpSessionId,
        "DOM.describeNode",
        { objectId: resolvedInput.result.objectId }
      );
      backendNodeId = described.node.backendNodeId;
    }

    await this.sendToSession(el.cdpSessionId, "DOM.setFileInputFiles", {
      backendNodeId,
      files: fileList
    });
  }

  /**
   * The desktop app intercepts file choosers in the main process (Electron never emits
   * Page.fileChooserOpened), so wait for the tab's "file-chooser" approval and answer it.
   */
  async waitForFileChooser(timeoutMs = 10_000): Promise<FileChooserHandle> {
    if (!this.bridge) {
      throw new Error("waitForFileChooser needs a page opened through a task space.");
    }
    return waitForFileChooserApproval(this.bridge, timeoutMs);
  }

  /** Runs `trigger` and resolves with the download it started on this tab. */
  async waitForDownload(
    trigger: () => Promise<void>,
    options: { timeoutMs?: number; saveAs?: string; approve?: boolean } = {}
  ): Promise<DownloadResult> {
    if (!this.bridge) {
      throw new Error("waitForDownload needs a page opened through a task space.");
    }
    const download = await waitForTabDownload(this.bridge, trigger, {
      timeoutMs: options.timeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
      ...(options.saveAs !== undefined ? { saveAs: options.saveAs } : {}),
      ...(options.approve !== undefined ? { approve: options.approve } : {})
    });
    const result: DownloadResult = {
      guid: download.id,
      url: download.url,
      suggestedFilename: download.fileName,
      filePath: download.savePath,
      saveAs: async (destPath: string) => {
        if (path.resolve(destPath) !== path.resolve(download.savePath)) {
          await mkdir(path.dirname(destPath), { recursive: true });
          await copyFile(download.savePath, destPath);
        }
        return destPath;
      }
    };
    if (options.saveAs) {
      await result.saveAs(options.saveAs);
    }
    return result;
  }

  async acceptDialog(promptText?: string): Promise<void> {
    await this.resolveDialog(true, promptText);
  }

  async dismissDialog(): Promise<void> {
    await this.resolveDialog(false);
  }

  /**
   * A dialog answered through the approval center (by the human or another process) is closed by
   * the browser without a Page.javascriptDialogClosed event reaching this session, so the pending
   * flag is re-checked against the tab's approvals before failing a command.
   */
  private async isDialogStillOpen(): Promise<boolean> {
    if (!this.bridge) {
      return true;
    }
    const pending = await listTabApprovals(this.bridge, "dialog");
    if (pending.length > 0) {
      return true;
    }
    this.pendingDialog = undefined;
    this.dialogSessionId = undefined;
    return false;
  }

  /**
   * Answers the dialog over CDP when this session saw it open; otherwise (another process
   * triggered it, or the desktop app holds it) resolves the tab's pending "dialog" approval.
   */
  private async resolveDialog(accept: boolean, promptText?: string): Promise<void> {
    if (this.pendingDialog || !this.bridge) {
      const params: Record<string, unknown> = { accept };
      if (promptText !== undefined) params.promptText = promptText;
      await this.dispatch(this.dialogSessionId, "Page.handleJavaScriptDialog", params);
      this.pendingDialog = undefined;
      this.dialogSessionId = undefined;
      return;
    }
    const [approval] = await listTabApprovals(this.bridge, "dialog");
    if (!approval) {
      throw new Error(`No dialog is open on page ${this.label}.`);
    }
    await resolveApproval(this.bridge, approval.id, {
      decision: accept ? "allow" : "deny",
      ...(promptText !== undefined ? { promptText } : {})
    });
  }

  /** Resolves with the next (or already open) JS dialog on this page. */
  async waitForDialog(timeoutMs = 15_000): Promise<DialogInfo> {
    if (this.pendingDialog) {
      return this.pendingDialog;
    }
    const abort = new AbortController();
    const viaCdp = this.cdp
      .waitForEvent("Page.javascriptDialogOpening", (_p, sid) => this.isOwnSession(sid), timeoutMs, {
        signal: abort.signal
      })
      .then(() => this.pendingDialog);
    const racers: Array<Promise<DialogInfo | undefined>> = [viaCdp];
    if (this.bridge) {
      racers.push(
        waitForTabApproval(this.bridge, "dialog", timeoutMs, abort.signal).then((a) =>
          a ? dialogFromApproval(a) : new Promise<undefined>(() => undefined)
        )
      );
    }
    try {
      const dialog = await Promise.race(racers);
      if (!dialog) throw new Error("Dialog closed before it could be read.");
      return dialog;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Timed out")) {
        throw new Error(`No dialog opened within ${timeoutMs}ms.`);
      }
      throw err;
    } finally {
      abort.abort();
    }
  }

  async screenshot(options: ScreenshotOptions = {}): Promise<Buffer> {
    const params: Record<string, unknown> = {
      format: options.format ?? "png"
    };
    if (options.fullPage) {
      params.captureBeyondViewport = true;
    }
    const { data } = await this.send<{ data: string }>("Page.captureScreenshot", params);
    const buffer = Buffer.from(data, "base64");
    if (options.path) {
      await mkdir(path.dirname(options.path), { recursive: true });
      await writeFile(options.path, buffer);
    }
    return buffer;
  }

  /**
   * Evaluate JS inside the page without ever calling `Runtime.enable`.
   */
  async evaluate<TResult = unknown, TArg = unknown>(
    fnOrExpression: ((arg: TArg) => TResult | Promise<TResult>) | string,
    arg?: TArg,
    options: { timeoutMs?: number } = {}
  ): Promise<TResult> {
    const expression =
      typeof fnOrExpression === "string"
        ? fnOrExpression
        : `(${fnOrExpression.toString()})(${arg === undefined ? "" : JSON.stringify(arg)})`;

    const params: Record<string, unknown> = { expression, returnByValue: true, awaitPromise: true };
    let sendOptions: CdpSendOptions = {};
    if (options.timeoutMs !== undefined) {
      // `timeout` stops a runaway synchronous script in the renderer; the client budget also
      // covers a promise that never settles.
      params.timeout = options.timeoutMs;
      sendOptions = { timeoutMs: options.timeoutMs + EVALUATE_TIMEOUT_SLACK_MS };
    }
    let res: {
      result?: { value?: TResult; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    const startedAt = Date.now();
    try {
      res = await this.send("Runtime.evaluate", params, sendOptions);
    } catch (err) {
      // Chromium answers a script stopped by `timeout` with a bare "Internal error".
      const overBudget = options.timeoutMs !== undefined && Date.now() - startedAt >= options.timeoutMs;
      if (overBudget && err instanceof Error && /CDP timeout|Internal error/.test(err.message)) {
        throw new Error(`Timed out (${options.timeoutMs}ms) evaluating script`);
      }
      throw err;
    }

    if (res.exceptionDetails) {
      const detail =
        res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "Evaluation error";
      if (options.timeoutMs !== undefined && /Execution was terminated/i.test(detail)) {
        throw new Error(`Timed out (${options.timeoutMs}ms) evaluating script`);
      }
      throw new Error(`Page.evaluate failed: ${detail}`);
    }

    return res.result?.value as TResult;
  }

  async fetch(url: string, options: PageFetchOptions = {}): Promise<PageFetchResult> {
    const res = await this.evaluate<PageFetchResult, { url: string; options: PageFetchOptions }>(
      async ({ url: targetUrl, options: fetchOpts }) => {
        const init: RequestInit = { method: fetchOpts.method ?? "GET" };
        if (fetchOpts.headers !== undefined) {
          init.headers = fetchOpts.headers;
        }
        if (fetchOpts.body !== undefined) {
          init.body = fetchOpts.body;
        }
        const resp = await window.fetch(targetUrl, init);
        const headers: Record<string, string> = {};
        resp.headers.forEach((v, k) => {
          headers[k] = v;
        });
        let body = "";
        if (fetchOpts.saveAs !== undefined) {
          // Binary-safe transfer: text decoding would corrupt images, archives and PDFs.
          const bytes = new Uint8Array(await resp.arrayBuffer());
          const CHUNK = 0x8000;
          for (let i = 0; i < bytes.length; i += CHUNK) {
            body += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
          }
          body = btoa(body);
        } else {
          body = await resp.text();
        }
        return {
          ok: resp.ok,
          status: resp.status,
          statusText: resp.statusText,
          url: resp.url,
          headers,
          body
        };
      },
      { url, options }
    );

    if (options.saveAs) {
      const bytes = Buffer.from(res.body, "base64");
      await mkdir(path.dirname(options.saveAs), { recursive: true });
      await writeFile(options.saveAs, bytes);
      res.body = bytes.toString("utf8");
    }
    return res;
  }

  /** Closes the tab through the app when possible so its tab strip and task space stay in sync. */
  async close(): Promise<void> {
    if (this.bridge) {
      await this.bridge.daemon.controlRequest("DELETE", `/v1/tabs/${encodeURIComponent(this.bridge.tabId)}`);
    } else {
      await this.cdp.send("Target.closeTarget", { targetId: this.targetId });
    }
    this.closed = true;
  }

  getLastSnapshot(): AccessibilitySnapshot | undefined {
    return this.lastSnapshot;
  }

  exportSnapshotRefs(): PersistedRefEntry[] {
    if (!this.lastSnapshot) {
      return [];
    }
    const out: PersistedRefEntry[] = [];
    for (const node of this.lastSnapshot.refMap.values()) {
      const entry: PersistedRefEntry = {
        ref: node.ref,
        axNodeId: node.axNodeId,
        role: node.role,
        name: node.name
      };
      if (node.backendDOMNodeId !== undefined) entry.backendDOMNodeId = node.backendDOMNodeId;
      if (node.frameId !== undefined) entry.frameId = node.frameId;
      out.push(entry);
    }
    return out;
  }

  restoreSnapshotRefs(entries: readonly PersistedRefEntry[]): void {
    const refMap = new Map<string, SnapshotNode>();
    for (const entry of entries) {
      const node: SnapshotNode = {
        ref: entry.ref,
        axNodeId: entry.axNodeId,
        role: entry.role,
        name: entry.name,
        states: [],
        children: []
      };
      if (entry.backendDOMNodeId !== undefined) node.backendDOMNodeId = entry.backendDOMNodeId;
      if (entry.frameId !== undefined) node.frameId = entry.frameId;
      refMap.set(entry.ref, node);
    }
    this.lastSnapshot = {
      nodes: [],
      refMap,
      stats: { rawNodeCount: refMap.size, retainedNodeCount: refMap.size },
      resolveRef: (ref: string) => refMap.get(ref.startsWith("@") ? ref : `@${ref}`),
      formatText: () => ""
    };
  }

  private async applyPermissionsForUrl(url: string): Promise<void> {
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      return;
    }
    // Desktop task spaces are Electron partitions ("persist:x"), not CDP browser contexts; their
    // permission prompts are answered by the app's approvals instead of Browser.setPermission.
    if (/^(persist:|gordian-isolated-)/.test(this.browserContextId)) {
      return;
    }
    const origin = new URL(url).origin;
    const effectiveContextId =
      this.browserContextId && this.browserContextId !== "default" ? this.browserContextId : undefined;
    try {
      await this.permissionEngine.applyToOrigin(this.cdp, origin, effectiveContextId);
    } catch (err) {
      warn(`Could not apply permission defaults for ${origin}`, err);
    }
  }

  private async dispatchMouseClickOnSession(
    sessionId: string,
    x: number,
    y: number,
    opts?: { clickCount?: number; button?: "left" | "right" | "middle" }
  ): Promise<void> {
    const button = opts?.button ?? "left";
    const clickCount = opts?.clickCount ?? 1;
    await this.sendToSession(sessionId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    for (let i = 1; i <= clickCount; i += 1) {
      await this.sendToSession(sessionId, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button,
        clickCount: i
      });
      await this.sendToSession(sessionId, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button,
        clickCount: i
      });
    }
  }

  private async dispatchSingleKey(
    def: { key: string; code: string; keyCode: number; text?: string },
    modifiers: number,
    sessionId: string,
    command?: string
  ): Promise<void> {
    if (def.text && modifiers === 0) {
      // Use rawKeyDown + char + keyUp so CDP never double-inserts characters on keyDown + char.
      await this.sendToSession(sessionId, "Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: def.key,
        code: def.code,
        windowsVirtualKeyCode: def.keyCode,
        modifiers
      });
      await this.sendToSession(sessionId, "Input.dispatchKeyEvent", {
        type: "char",
        key: def.key,
        code: def.code,
        text: def.text,
        unmodifiedText: def.text,
        windowsVirtualKeyCode: def.keyCode,
        modifiers
      });
      await this.sendToSession(sessionId, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: def.key,
        code: def.code,
        windowsVirtualKeyCode: def.keyCode,
        modifiers
      });
      return;
    }

    const downParams: Record<string, unknown> = {
      type: "keyDown",
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      modifiers
    };
    if (command) {
      downParams.commands = [command];
    }
    await this.sendToSession(sessionId, "Input.dispatchKeyEvent", downParams);
    await this.sendToSession(sessionId, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      modifiers
    });
  }

  private async dispatchPasteText(text: string, targetEl?: ResolvedElement): Promise<void> {
    const el = targetEl ?? this.focusedElement;
    const sessionId = el?.cdpSessionId ?? (await this.resolveFocusedSessionId());
    const pasteFn = `function() {
      let active = this && this.nodeType === 1 ? this : document.activeElement;
      while (active) {
        if (active.shadowRoot && active.shadowRoot.activeElement) {
          active = active.shadowRoot.activeElement;
          continue;
        }
        try {
          if (active.tagName === "IFRAME" && active.contentDocument && active.contentDocument.activeElement) {
            active = active.contentDocument.activeElement;
            continue;
          }
        } catch {}
        break;
      }
      if (!active) return { handled: false, isSingleCharInput: false };
      const isSingleCharInput = active instanceof HTMLInputElement && active.maxLength === 1;
      let handled = false;
      try {
        const dt = new DataTransfer();
        dt.setData("text/plain", ${JSON.stringify(text)});
        const evt = new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt
        });
        handled = !active.dispatchEvent(evt);
      } catch {
        handled = false;
      }
      return { handled, isSingleCharInput };
    }`;

    const pasteCheck = el
      ? await this.sendToSession<{
          result?: { value?: { handled?: boolean; isSingleCharInput?: boolean } };
        }>(sessionId, "Runtime.callFunctionOn", {
          objectId: el.objectId,
          returnByValue: true,
          functionDeclaration: pasteFn
        }).catch(rethrowFatalPageError)
      : await this.sendToSession<{
          result?: { value?: { handled?: boolean; isSingleCharInput?: boolean } };
        }>(sessionId, "Runtime.evaluate", {
          returnByValue: true,
          expression: `(${pasteFn})()`
        }).catch(rethrowFatalPageError);

    const status = pasteCheck?.result?.value;
    if (status?.handled) {
      return;
    }
    if (status?.isSingleCharInput && text.length > 1) {
      for (const ch of text) {
        const def = ch === "\n" || ch === "\r" ? KEY_MAP.Enter! : resolveKeyInput(ch);
        await this.dispatchSingleKey(def, 0, sessionId);
      }
      return;
    }
    await this.sendToSession(sessionId, "Input.insertText", { text });
  }

  private async dispatchKeyChord(chord: string): Promise<void> {
    const parts = chord
      .split("+")
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length === 0) {
      return;
    }

    const sessionId = await this.resolveFocusedSessionId();
    const rawMain = parts[parts.length - 1]!;
    const modParts = parts.slice(0, -1).map((m) =>
      m === "ControlOrMeta" ? (process.platform === "darwin" ? "Meta" : "Control") : m
    );

    let modifiers = 0;
    for (const mod of modParts) {
      if (mod === "Alt") modifiers |= 1;
      else if (mod === "Control") modifiers |= 2;
      else if (mod === "Meta") modifiers |= 4;
      else if (mod === "Shift") modifiers |= 8;
    }

    for (const mod of modParts) {
      const modDef = resolveKeyInput(mod);
      await this.sendToSession(sessionId, "Input.dispatchKeyEvent", {
        type: "keyDown",
        key: modDef.key,
        code: modDef.code,
        windowsVirtualKeyCode: modDef.keyCode,
        modifiers
      });
    }

    const mainDef = resolveKeyInput(rawMain);
    const primaryModifier = process.platform === "darwin" ? 4 : 2;
    const editingCommands: Record<string, string> = {
      a: "selectAll",
      c: "copy",
      x: "cut",
      v: "paste",
      z: "undo"
    };
    const cmd = modifiers === primaryModifier ? editingCommands[mainDef.key.toLowerCase()] : undefined;
    await this.dispatchSingleKey(mainDef, modifiers, sessionId, cmd);

    for (const mod of [...modParts].reverse()) {
      const modDef = resolveKeyInput(mod);
      await this.sendToSession(sessionId, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: modDef.key,
        code: modDef.code,
        windowsVirtualKeyCode: modDef.keyCode,
        modifiers: 0
      });
    }
  }

  private async focusElement(el: ResolvedElement): Promise<void> {
    await this.sendToSession(el.cdpSessionId, "DOM.focus", {
      backendNodeId: el.backendDOMNodeId
    });
    await this.sendToSession(el.cdpSessionId, "Runtime.callFunctionOn", {
      objectId: el.objectId,
      functionDeclaration: `function() {
        let active = document.activeElement;
        while (active && active.shadowRoot && active.shadowRoot.activeElement) {
          active = active.shadowRoot.activeElement;
        }
        if (active !== this && typeof this.focus === "function") {
          this.focus({ preventScroll: true });
        }
      }`
    }).catch(rethrowFatalPageError);
    this.focusedSessionId = el.cdpSessionId;
    this.focusedElement = el;
  }

  private async resolveTarget(target: string): Promise<ResolvedElement> {
    const refCandidate = normalizeRefToken(target);
    if (refCandidate) {
      const refNode: SnapshotNode | undefined = this.lastSnapshot?.resolveRef(refCandidate);
      if (!refNode || refNode.backendDOMNodeId === undefined) {
        throw new Error(`Unknown snapshot ref "${target}". Run page.snapshot() first.`);
      }
      const cdpSessionId = await this.getSessionIdForFrame(refNode.frameId);
      const resolved = await this.sendToSession<{ object: { objectId?: string } }>(
        cdpSessionId,
        "DOM.resolveNode",
        { backendNodeId: refNode.backendDOMNodeId }
      );
      if (!resolved.object.objectId) {
        throw new Error(`Snapshot ref "${target}" is detached from the DOM.`);
      }
      const out: ResolvedElement = {
        backendDOMNodeId: refNode.backendDOMNodeId,
        objectId: resolved.object.objectId,
        cdpSessionId
      };
      if (refNode.frameId !== undefined) {
        out.frameId = refNode.frameId;
      }
      return out;
    }

    const expression = buildSelectorLookupExpression(target);
    // 1) main document, 2) cross-process iframe documents, 3) same-process child frames, which
    // share a session with their parent but need their own execution context.
    const main = await this.lookupSelectorIn(target, expression, this.currentSessionId);
    if (main) return main;
    await this.refreshFrameMap();
    for (const { sessionId } of [...this.oopifSessions.values()]) {
      const found = await this.lookupSelectorIn(target, expression, sessionId);
      if (found) return found;
    }
    for (const frame of [...this.frameMap.values()]) {
      if (frame.frameId === frame.sessionRootFrameId) continue;
      const contextId = await this.frameContextId(frame);
      if (contextId === undefined) continue;
      const found = await this.lookupSelectorIn(target, expression, frame.cdpSessionId, contextId);
      if (found) return { ...found, frameId: frame.frameId };
    }
    throw new Error(`No element matched selector: ${target}`);
  }

  /** Isolated world in a same-process child frame (invisible to page scripts), cached per frame. */
  private async frameContextId(frame: FrameSessionEntry): Promise<number | undefined> {
    const cached = this.frameContexts.get(frame.frameId);
    if (cached !== undefined) return cached;
    try {
      const { executionContextId } = await this.sendToSession<{ executionContextId: number }>(
        frame.cdpSessionId,
        "Page.createIsolatedWorld",
        { frameId: frame.frameId, worldName: ISOLATED_WORLD_NAME }
      );
      this.frameContexts.set(frame.frameId, executionContextId);
      return executionContextId;
    } catch (err) {
      if (err instanceof DialogOpenError || err instanceof PageCrashedError || err instanceof PageClosedError) throw err;
      // The frame navigated away or was removed between listing and querying it.
      return undefined;
    }
  }

  private async lookupSelectorIn(
    target: string,
    expression: string,
    sessionId: string,
    contextId?: number
  ): Promise<ResolvedElement | undefined> {
    let evalRes: { result?: { objectId?: string }; exceptionDetails?: { exception?: { className?: string; description?: string }; text?: string } };
    try {
      evalRes = await this.sendToSession(sessionId, "Runtime.evaluate", {
        expression,
        returnByValue: false,
        ...(contextId !== undefined ? { contextId } : {})
      });
    } catch (err) {
      if (sessionId === this.currentSessionId || err instanceof DialogOpenError || err instanceof PageCrashedError) throw err;
      // A detached iframe session or a destroyed frame context simply has no match.
      this.forgetOopifSession(sessionId);
      if (contextId !== undefined) {
        for (const [frameId, ctx] of this.frameContexts) if (ctx === contextId) this.frameContexts.delete(frameId);
      }
      return undefined;
    }
    const exception = evalRes.exceptionDetails;
    if (exception) {
      const detail = exception.exception?.description ?? exception.text ?? "lookup failed";
      if (exception.exception?.className === "SyntaxError" || /SyntaxError|not a valid selector/.test(detail)) {
        throw new SelectorSyntaxError(target, detail.split("\n")[0] ?? detail);
      }
      throw new Error(`Selector lookup for "${target}" failed: ${detail}`);
    }
    const objectId = evalRes.result?.objectId;
    if (!objectId) return undefined;
    const described = await this.sendToSession<{ node: { backendNodeId: number; frameId?: string } }>(
      sessionId,
      "DOM.describeNode",
      { objectId }
    );
    const out: ResolvedElement = { backendDOMNodeId: described.node.backendNodeId, objectId, cdpSessionId: sessionId };
    if (described.node.frameId !== undefined) out.frameId = described.node.frameId;
    return out;
  }

  private async scrollAndGetCenter(el: ResolvedElement): Promise<{ x: number; y: number }> {
    const coords = await this.scrollAndGetCoordinates(el);
    return coords.viewportPoint;
  }

  private async scrollAndGetCoordinates(el: ResolvedElement): Promise<ElementCoordinates> {
    await this.scrollElementAndAncestorsIntoView(el);
    let coords = await this.computeElementCoordinates(el);

    if (el.cdpSessionId !== this.sessionId || (el.frameId && el.frameId !== this.mainFrameId)) {
      const vp = await this.evaluate<{ width: number; height: number }>(() => ({
        width: window.innerWidth,
        height: window.innerHeight
      })).catch(rethrowFatalPageError);
      if (vp && vp.width > 0 && vp.height > 0) {
        const dx =
          coords.viewportPoint.x < 0 || coords.viewportPoint.x > vp.width
            ? coords.viewportPoint.x - vp.width / 2
            : 0;
        const dy =
          coords.viewportPoint.y < 0 || coords.viewportPoint.y > vp.height
            ? coords.viewportPoint.y - vp.height / 2
            : 0;
        if (dx !== 0 || dy !== 0) {
          await this.evaluate(([x, y]: [number, number]) => window.scrollBy(x, y), [dx, dy]);
          coords = await this.computeElementCoordinates(el);
        }
      }
    }
    return coords;
  }

  private async scrollElementAndAncestorsIntoView(el: ResolvedElement): Promise<void> {
    const resolvedFrameId = await this.ensureElementFrameId(el);
    if (resolvedFrameId && (!this.mainFrameId || !this.frameMap.has(resolvedFrameId))) {
      await this.refreshFrameMap().catch(rethrowFatalPageError);
    }
    const frameId = resolvedFrameId ?? this.getSessionRootFrameId(el.cdpSessionId);

    if (frameId && this.mainFrameId && frameId !== this.mainFrameId) {
      const ancestors = this.getChildFrameChain(frameId);
      for (const ancestorFrameId of ancestors) {
        const parentId = this.frameMap.get(ancestorFrameId)?.parentId;
        const parentSessionId =
          (parentId ? this.frameMap.get(parentId)?.cdpSessionId : undefined) ?? this.sessionId;
        try {
          const owner = await this.sendToSession<{ backendNodeId?: number }>(
            parentSessionId,
            "DOM.getFrameOwner",
            { frameId: ancestorFrameId }
          );
          if (owner.backendNodeId !== undefined) {
            await this.sendToSession(parentSessionId, "DOM.scrollIntoViewIfNeeded", {
              backendNodeId: owner.backendNodeId
            });
          }
        } catch (err) {
          rethrowFatalPageError(err);
          // Ignore transient frame owner lookup failures while scrolling ancestors.
        }
      }
    }

    try {
      await this.sendToSession(el.cdpSessionId, "DOM.scrollIntoViewIfNeeded", {
        backendNodeId: el.backendDOMNodeId
      });
    } catch (err) {
      rethrowFatalPageError(err);
      // Fallback to JS scrollIntoView if layout box is not immediately resolvable.
    }

    await this.sendToSession(el.cdpSessionId, "Runtime.callFunctionOn", {
      objectId: el.objectId,
      returnByValue: true,
      functionDeclaration: `function() {
        if (typeof this.scrollIntoView === "function") {
          this.scrollIntoView({ block: "center", inline: "center" });
        }
      }`
    }).catch(rethrowFatalPageError);
  }

  private async computeElementCoordinates(el: ResolvedElement): Promise<ElementCoordinates> {
    const elFrameId = await this.ensureElementFrameId(el);
    if (elFrameId && (!this.mainFrameId || !this.frameMap.has(elFrameId))) {
      await this.refreshFrameMap().catch(rethrowFatalPageError);
    }

    let localBox: BoundingBox | undefined;
    let fromContentQuads = false;

    try {
      const quadsRes = await this.sendToSession<{ quads?: number[][] }>(
        el.cdpSessionId,
        "DOM.getContentQuads",
        { backendNodeId: el.backendDOMNodeId }
      );
      localBox = pickQuadBoundingBox(quadsRes.quads);
      if (localBox) {
        fromContentQuads = true;
      }
    } catch (err) {
      rethrowFatalPageError(err);
      // Fallback to getBoundingClientRect when DOM.getContentQuads is unavailable.
    }

    if (!localBox) {
      const rectRes = await this.sendToSession<{
        result?: { value?: BoundingBox };
      }>(el.cdpSessionId, "Runtime.callFunctionOn", {
        objectId: el.objectId,
        returnByValue: true,
        functionDeclaration: `function() {
          const r = this.getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        }`
      });
      localBox = rectRes.result?.value;
    }

    if (!localBox || (localBox.width === 0 && localBox.height === 0)) {
      throw new Error("Target element has zero layout bounding box.");
    }

    const sessionRootFrameId = this.getSessionRootFrameId(el.cdpSessionId, elFrameId);
    const startFrameId = fromContentQuads ? sessionRootFrameId : (elFrameId ?? sessionRootFrameId);
    const offset = await this.computeAncestorFrameOffset(startFrameId);

    const box: BoundingBox = {
      x: localBox.x + offset.x,
      y: localBox.y + offset.y,
      width: localBox.width,
      height: localBox.height
    };
    const viewportPoint = {
      x: box.x + box.width / 2,
      y: box.y + box.height / 2
    };

    let dispatchPoint = viewportPoint;
    if (el.cdpSessionId !== this.sessionId) {
      const intraOffset = fromContentQuads
        ? { x: 0, y: 0 }
        : await this.computeAncestorFrameOffset(startFrameId, sessionRootFrameId);
      dispatchPoint = {
        x: localBox.x + intraOffset.x + localBox.width / 2,
        y: localBox.y + intraOffset.y + localBox.height / 2
      };
    }

    return {
      box,
      viewportPoint,
      dispatchSessionId: el.cdpSessionId,
      dispatchPoint
    };
  }

  private async computeAncestorFrameOffset(
    fromFrameId: string | undefined,
    stopFrameId: string | undefined = this.mainFrameId
  ): Promise<{ x: number; y: number }> {
    let offsetX = 0;
    let offsetY = 0;
    let current = fromFrameId;
    const visited = new Set<string>();

    while (current && stopFrameId && current !== stopFrameId && !visited.has(current)) {
      visited.add(current);
      const entry = this.frameMap.get(current);
      const parentId = entry?.parentId;
      if (!parentId) {
        break;
      }
      const parentEntry = this.frameMap.get(parentId);
      const parentSessionId = parentEntry?.cdpSessionId ?? this.sessionId;
      const parentRootFrameId = parentEntry?.sessionRootFrameId ?? stopFrameId;

      const ownerOffset = await this.readFrameOwnerOffset(parentSessionId, current);
      if (!ownerOffset) {
        break;
      }
      offsetX += ownerOffset.x;
      offsetY += ownerOffset.y;
      current = ownerOffset.relativeToSessionRoot ? parentRootFrameId : parentId;
    }

    return { x: offsetX, y: offsetY };
  }

  private async readFrameOwnerOffset(
    parentSessionId: string,
    childFrameId: string
  ): Promise<{ x: number; y: number; relativeToSessionRoot: boolean } | undefined> {
    try {
      const owner = await this.sendToSession<{ backendNodeId?: number }>(
        parentSessionId,
        "DOM.getFrameOwner",
        { frameId: childFrameId }
      );
      if (owner.backendNodeId === undefined) {
        return undefined;
      }
      try {
        const boxModel = await this.sendToSession<{ model?: { content?: number[] } }>(
          parentSessionId,
          "DOM.getBoxModel",
          { backendNodeId: owner.backendNodeId }
        );
        const content = boxModel.model?.content;
        if (content && content.length >= 2) {
          return { x: content[0]!, y: content[1]!, relativeToSessionRoot: true };
        }
      } catch (err) {
        rethrowFatalPageError(err);
        // Fallback to getBoundingClientRect + border/padding if getBoxModel is unavailable.
      }

      const resolved = await this.sendToSession<{ object?: { objectId?: string } }>(
        parentSessionId,
        "DOM.resolveNode",
        { backendNodeId: owner.backendNodeId }
      );
      if (!resolved.object?.objectId) {
        return undefined;
      }
      const rectRes = await this.sendToSession<{
        result?: { value?: { x: number; y: number } };
      }>(parentSessionId, "Runtime.callFunctionOn", {
        objectId: resolved.object.objectId,
        returnByValue: true,
        functionDeclaration: `function() {
          const r = this.getBoundingClientRect();
          const cs = window.getComputedStyle(this);
          const bl = Number.parseFloat(cs.borderLeftWidth) || 0;
          const bt = Number.parseFloat(cs.borderTopWidth) || 0;
          const pl = Number.parseFloat(cs.paddingLeft) || 0;
          const pt = Number.parseFloat(cs.paddingTop) || 0;
          return { x: r.left + bl + pl, y: r.top + bt + pt };
        }`
      });
      const val = rectRes.result?.value;
      return val ? { x: val.x, y: val.y, relativeToSessionRoot: false } : undefined;
    } catch (err) {
      rethrowFatalPageError(err);
      return undefined;
    }
  }

  private getSessionRootFrameId(cdpSessionId: string, fallbackFrameId?: string): string | undefined {
    if (cdpSessionId === this.sessionId) {
      return this.mainFrameId ?? fallbackFrameId;
    }
    for (const entry of this.oopifSessions.values()) {
      if (entry.sessionId === cdpSessionId) {
        return entry.targetId;
      }
    }
    return fallbackFrameId;
  }

  private getChildFrameChain(frameId: string): string[] {
    const chain: string[] = [];
    const visited = new Set<string>();
    let cur: string | undefined = frameId;
    while (cur && cur !== this.mainFrameId && !visited.has(cur)) {
      visited.add(cur);
      chain.push(cur);
      cur = this.frameMap.get(cur)?.parentId;
    }
    return chain.reverse();
  }

  private async ensureElementFrameId(el: ResolvedElement): Promise<string | undefined> {
    if (el.frameId) {
      return el.frameId;
    }
    try {
      const described = await this.sendToSession<{ node?: { frameId?: string } }>(
        el.cdpSessionId,
        "DOM.describeNode",
        { backendNodeId: el.backendDOMNodeId }
      );
      if (described.node?.frameId) {
        el.frameId = described.node.frameId;
      }
    } catch (err) {
      rethrowFatalPageError(err);
      // Ignore describeNode failure if element is already resolved without frame metadata.
    }
    return el.frameId;
  }

  private async getSessionIdForFrame(frameId?: string): Promise<string> {
    if (!frameId) {
      return this.sessionId;
    }
    const existing = this.frameMap.get(frameId);
    if (existing) {
      return existing.cdpSessionId;
    }
    await this.refreshFrameMap().catch(rethrowFatalPageError);
    return this.frameMap.get(frameId)?.cdpSessionId ?? this.sessionId;
  }

  private async refreshFrameMap(): Promise<void> {
    const frameRes = await this.send<{ frameTree?: FrameTreeNode }>("Page.getFrameTree");
    if (!frameRes?.frameTree?.frame) {
      return;
    }
    const { frameTree } = frameRes;
    const mainFrameId = frameTree.frame.id;
    this.mainFrameId = mainFrameId;
    this.frameMap.clear();
    this.registerFrameTree(frameTree, this.sessionId, mainFrameId, false);

    let targets: TargetInfoEntry[] = [];
    try {
      const res = await this.cdp.send<{ targetInfos?: TargetInfoEntry[] }>("Target.getTargets");
      targets = res.targetInfos ?? [];
    } catch (err) {
      rethrowFatalPageError(err);
      return;
    }

    const iframeTargets = targets.filter((t) => t.type === "iframe" && t.parentFrameId);
    let added = true;
    while (added) {
      added = false;
      for (const target of iframeTargets) {
        if (this.frameMap.has(target.targetId)) {
          continue;
        }
        if (!target.parentFrameId || !this.frameMap.has(target.parentFrameId)) {
          continue;
        }
        const sessionId = await this.ensureOopifSession(target.targetId);
        if (!sessionId) {
          continue;
        }
        added = true;
        this.frameMap.set(target.targetId, {
          frameId: target.targetId,
          parentId: target.parentFrameId,
          cdpSessionId: sessionId,
          sessionRootFrameId: target.targetId,
          isOopif: true
        });
        try {
          const subTree = await this.sendToSession<{ frameTree: FrameTreeNode }>(
            sessionId,
            "Page.getFrameTree"
          );
          this.registerFrameTree(subTree.frameTree, sessionId, target.targetId, true, target.parentFrameId);
        } catch (err) {
          rethrowFatalPageError(err);
          // Keep root OOPIF entry even if child Page.getFrameTree fails.
        }
      }
    }
  }

  private registerFrameTree(
    node: FrameTreeNode,
    cdpSessionId: string,
    sessionRootFrameId: string,
    isOopif: boolean,
    overrideParentId?: string
  ): void {
    const parentId = overrideParentId ?? node.frame.parentId;
    const entry: FrameSessionEntry = {
      frameId: node.frame.id,
      cdpSessionId,
      sessionRootFrameId,
      isOopif
    };
    if (parentId !== undefined) {
      entry.parentId = parentId;
    }
    this.frameMap.set(node.frame.id, entry);
    for (const child of node.childFrames ?? []) {
      this.registerFrameTree(child, cdpSessionId, sessionRootFrameId, isOopif);
    }
  }

  private async ensureOopifSession(targetId: string): Promise<string | undefined> {
    const cached = this.oopifSessions.get(targetId);
    if (cached) {
      return cached.sessionId;
    }
    try {
      const attached = await this.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId,
        flatten: true
      });
      await this.sendToSession(attached.sessionId, "Page.enable");
      await this.sendToSession(attached.sessionId, "DOM.enable");
      await this.sendToSession(attached.sessionId, "Accessibility.enable");
      this.oopifSessions.set(targetId, { targetId, sessionId: attached.sessionId });
      return attached.sessionId;
    } catch (err) {
      rethrowFatalPageError(err);
      return undefined;
    }
  }

  private async findParentIframeAxNode(
    entry: FrameSessionEntry,
    iframeByOwnerKey: ReadonlyMap<string, RawAxNode>,
    fallbackIframeParent?: RawAxNode
  ): Promise<RawAxNode | undefined> {
    if (entry.parentId) {
      const parentSessionId = this.frameMap.get(entry.parentId)?.cdpSessionId ?? this.sessionId;
      try {
        const owner = await this.sendToSession<{ backendNodeId?: number }>(
          parentSessionId,
          "DOM.getFrameOwner",
          { frameId: entry.frameId }
        );
        if (owner.backendNodeId !== undefined) {
          const matched = iframeByOwnerKey.get(`${parentSessionId}:${owner.backendNodeId}`);
          if (matched) {
            return matched;
          }
        }
      } catch (err) {
        rethrowFatalPageError(err);
        // Fallback to first available Iframe node when owner lookup fails.
      }
    }
    return fallbackIframeParent;
  }

  private async resolveIframeFrameId(
    backendDOMNodeId: number,
    cdpSessionId: string = this.sessionId
  ): Promise<string | undefined> {
    try {
      const described = await this.sendToSession<{
        node: { frameId?: string; contentDocument?: { frameId?: string } };
      }>(cdpSessionId, "DOM.describeNode", {
        backendNodeId: backendDOMNodeId
      });
      return described.node.contentDocument?.frameId ?? described.node.frameId;
    } catch (err) {
      rethrowFatalPageError(err);
      return undefined;
    }
  }
}

function pickQuadBoundingBox(quads?: number[][]): BoundingBox | undefined {
  if (!quads || quads.length === 0) {
    return undefined;
  }
  for (const q of quads) {
    if (!q || q.length < 8) {
      continue;
    }
    const xs = [q[0]!, q[2]!, q[4]!, q[6]!];
    const ys = [q[1]!, q[3]!, q[5]!, q[7]!];
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const width = maxX - minX;
    const height = maxY - minY;
    if (width > 0 || height > 0) {
      return { x: minX, y: minY, width, height };
    }
  }
  return undefined;
}

function prefixAxSubtree(nodes: readonly RawAxNode[], frameId: string): RawAxNode[] {
  const prefix = `${frameId}:`;
  return nodes.map((node) => {
    const mapped: RawAxNode = {
      ...node,
      nodeId: `${prefix}${node.nodeId}`,
      frameId
    };
    if (node.childIds) {
      mapped.childIds = node.childIds.map((id) => `${prefix}${id}`);
    }
    return mapped;
  });
}

function normalizeRefToken(target: string): string | undefined {
  if (/^@e\d+$/.test(target)) return target;
  if (/^e\d+$/.test(target)) return `@${target}`;
  if (/^@\d+$/.test(target)) return `@e${target.slice(1)}`;
  if (/^ref=e?\d+$/.test(target)) {
    const raw = target.slice("ref=".length);
    return raw.startsWith("e") ? `@${raw}` : `@e${raw}`;
  }
  return undefined;
}

const KEY_MAP: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  Control: { key: "Control", code: "ControlLeft", keyCode: 17 },
  Meta: { key: "Meta", code: "MetaLeft", keyCode: 91 },
  Alt: { key: "Alt", code: "AltLeft", keyCode: 18 },
  Shift: { key: "Shift", code: "ShiftLeft", keyCode: 16 }
};

function resolveKeyInput(keyName: string): { key: string; code: string; keyCode: number; text?: string } {
  const known = KEY_MAP[keyName];
  if (known) {
    return known;
  }
  if (keyName.length === 1) {
    const upper = keyName.toUpperCase();
    const keyCode = upper.charCodeAt(0);
    const code = /[A-Z]/.test(upper) ? `Key${upper}` : /\d/.test(upper) ? `Digit${upper}` : keyName;
    return { key: keyName, code, keyCode, text: keyName };
  }
  return { key: keyName, code: keyName, keyCode: 0 };
}

function splitNthSuffix(rawTarget: string): { selector: string; nth: number | undefined } {
  const match = rawTarget.match(/^(.*?)\s*>>\s*nth=(-?\d+)\s*$/);
  if (!match) {
    return { selector: rawTarget, nth: undefined };
  }
  return { selector: match[1]!.trim(), nth: Number.parseInt(match[2]!, 10) };
}

function normalizeCssSelector(target: string): string {
  if (target.startsWith("loc=css:")) {
    return target.slice("loc=css:".length);
  }
  if (target.startsWith("css=")) {
    return target.slice("css=".length);
  }
  return target;
}

function buildSelectorLookupExpression(rawTarget: string): string {
  const { selector, nth } = splitNthSuffix(rawTarget);
  const pickIndex = nth ?? 0;

  const pickHelper = `
    function pickMatch(list, nthIdx) {
      if (!list || list.length === 0) return null;
      if (nthIdx < 0) return list[list.length + nthIdx] || null;
      return list[nthIdx] || null;
    }
    function queryAllDeep(root, sel) {
      const out = [];
      out.push(...root.querySelectorAll(sel));
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node;
      while ((node = walker.nextNode())) {
        if (node.shadowRoot) {
          out.push(...queryAllDeep(node.shadowRoot, sel));
        }
      }
      return out;
    }
  `;

  if (selector.startsWith("text=")) {
    const rawQuery = selector.slice("text=".length);
    const exact = rawQuery.startsWith('"') && rawQuery.endsWith('"');
    const query = exact ? rawQuery.slice(1, -1) : rawQuery;
    return `(() => {
      ${pickHelper}
      const q = ${JSON.stringify(query)};
      const exact = ${JSON.stringify(exact)};
      const norm = (el) => (el.textContent || "").trim().replace(/\\s+/g, " ");
      const contains = (el) => norm(el).toLowerCase().includes(q.toLowerCase());
      const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
      const matches = [];
      let node;
      while ((node = walker.nextNode())) {
        // Substring mode wants the innermost element holding the text, which may also hold an
        // icon (e.g. <div><i class="icon"></i>Download</div>), so "no child elements" is too strict.
        if (exact ? norm(node) === q : contains(node) && ![...node.children].some(contains)) {
          matches.push(node);
        }
      }
      return pickMatch(matches, ${pickIndex});
    })()`;
  }

  if (selector.startsWith("loc=href:")) {
    const hrefQuery = selector.slice("loc=href:".length);
    return `(() => {
      ${pickHelper}
      const q = ${JSON.stringify(hrefQuery)};
      const candidates = queryAllDeep(document, "[href]");
      const matches = candidates.filter((el) => {
        const raw = el.getAttribute("href") || "";
        return raw === q || (el.href || "").includes(q) || raw.includes(q);
      });
      return pickMatch(matches, ${pickIndex});
    })()`;
  }

  if (selector.startsWith("loc=role:")) {
    const rest = selector.slice("loc=role:".length).trim();
    const roleMatch = rest.match(/^([a-zA-Z0-9_-]+)(?:\[name(\*)?=['"]([^'"]*)['"]\])?$/);
    const role = (roleMatch?.[1] ?? rest).toLowerCase();
    const isSubstr = Boolean(roleMatch?.[2]);
    const nameQuery = roleMatch?.[3];
    return `(() => {
      ${pickHelper}
      const targetRole = ${JSON.stringify(role)};
      const nameQuery = ${JSON.stringify(nameQuery ?? null)};
      const isSubstr = ${JSON.stringify(isSubstr)};
      const roleSelectorMap = {
        button: "button, [role='button'], input[type='button'], input[type='submit'], input[type='reset']",
        link: "a[href], [role='link']",
        textbox: "input:not([type]), input[type='text'], input[type='email'], input[type='password'], input[type='search'], input[type='url'], textarea, [role='textbox']",
        combobox: "select, [role='combobox']",
        checkbox: "input[type='checkbox'], [role='checkbox']",
        radio: "input[type='radio'], [role='radio']"
      };
      const sel = roleSelectorMap[targetRole] || ("[role='" + targetRole + "']");
      const candidates = queryAllDeep(document, sel);
      const getAccName = (el) => {
        const aria = el.getAttribute("aria-label");
        if (aria) return aria.trim();
        if (el.id) {
          const lbl = document.querySelector("label[for='" + CSS.escape(el.id) + "']");
          if (lbl) return (lbl.textContent || "").trim();
        }
        return (el.getAttribute("placeholder") || el.value || el.textContent || "").trim().replace(/\\s+/g, " ");
      };
      const matches = nameQuery === null
        ? candidates
        : candidates.filter((el) => {
            const acc = getAccName(el);
            return isSubstr ? acc.includes(nameQuery) : acc === nameQuery;
          });
      return pickMatch(matches, ${pickIndex});
    })()`;
  }

  if (selector.startsWith("xpath=")) {
    const xp = selector.slice("xpath=".length);
    return `(() => {
      ${pickHelper}
      const res = document.evaluate(${JSON.stringify(xp)}, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      const matches = [];
      for (let i = 0; i < res.snapshotLength; i++) matches.push(res.snapshotItem(i));
      return pickMatch(matches, ${pickIndex});
    })()`;
  }

  const cssSelector = normalizeCssSelector(selector);
  return `(() => {
    ${pickHelper}
    return pickMatch(queryAllDeep(document, ${JSON.stringify(cssSelector)}), ${pickIndex});
  })()`;
}

/**
 * Runs on the element: why a real pointer click at its center would not reach it, or null.
 * Hit-testing walks composed ancestors so clicks on text/icons inside the element still count.
 */
const CLICK_BLOCKER_FN = `function() {
  if (!this.isConnected) return "it is no longer attached to the page";
  const style = window.getComputedStyle(this);
  const r = this.getBoundingClientRect();
  if (style.display === "none" || style.visibility === "hidden" || (r.width === 0 && r.height === 0)) {
    return "it is not visible";
  }
  if ((this.matches && this.matches(":disabled")) || this.getAttribute("aria-disabled") === "true") {
    return "it is disabled";
  }
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  let hit = this.ownerDocument.elementFromPoint(x, y);
  while (hit && hit.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  if (!hit) return "it is outside the visible area";
  for (let n = hit; n; n = n.parentNode || n.host) {
    if (n === this) return null;
  }
  const id = hit.id ? "#" + hit.id : "";
  const cls = typeof hit.className === "string" && hit.className.trim()
    ? "." + hit.className.trim().split(/\\s+/).join(".")
    : "";
  return "it is covered by <" + hit.tagName.toLowerCase() + id + cls + ">";
}`;

/**
 * Best-effort CDP steps (frame offsets, iframe owners, scroll hints) may fail transiently and
 * fall back, but a dialog, crash or closed tab must never be hidden behind that fallback.
 */
function rethrowFatalPageError(err: unknown): undefined {
  if (err instanceof DialogOpenError || err instanceof PageCrashedError || err instanceof PageClosedError) {
    throw err;
  }
  return undefined;
}
