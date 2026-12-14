import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { WebSocketCdpClient } from "../cdp/client.js";
import {
  AccessibilitySnapshotBuilder,
  type AccessibilitySnapshot,
  type RawAxNode,
  type SnapshotNode
} from "../snapshot/ax-snapshot.js";
import { applyCdpStealth, DEFAULT_STEALTH_PROFILE, type StealthProfile } from "../stealth/cdp-stealth.js";
import { PermissionPolicyEngine } from "../permissions/policy.js";

export interface GordianPageOptions {
  cdp: WebSocketCdpClient;
  sessionId: string;
  targetId: string;
  browserContextId: string;
  label: string;
  downloadDir?: string;
  permissionEngine?: PermissionPolicyEngine;
  stealth?: StealthProfile | false;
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

export interface DialogInfo {
  type: string;
  message: string;
  defaultPrompt?: string;
  url: string;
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
  state?: "attached" | "visible";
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
export class GordianPage {
  readonly cdp: WebSocketCdpClient;
  readonly sessionId: string;
  readonly targetId: string;
  readonly browserContextId: string;
  readonly label: string;

  private readonly downloadDir: string | undefined;
  private readonly permissionEngine: PermissionPolicyEngine;
  private readonly stealth: StealthProfile | false;
  private readonly snapshotBuilder = new AccessibilitySnapshotBuilder();
  private lastSnapshot: AccessibilitySnapshot | undefined;
  private pendingDialog: DialogInfo | undefined;
  private initialized = false;
  private mainFrameId: string | undefined;
  private focusedSessionId: string | undefined;
  private focusedElement: ResolvedElement | undefined;
  private readonly frameMap = new Map<string, FrameSessionEntry>();
  private readonly oopifSessions = new Map<string, { targetId: string; sessionId: string }>();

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
    this.sessionId = options.sessionId;
    this.targetId = options.targetId;
    this.browserContextId = options.browserContextId;
    this.label = options.label;
    this.downloadDir = options.downloadDir;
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

  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }
    // Enable Page/DOM/Accessibility ONLY — intentionally omit Runtime.enable for stealth.
    await this.send("Page.enable");
    await this.send("DOM.enable");
    await this.send("Accessibility.enable");

    this.cdp.on("Page.javascriptDialogOpening", (params, sid) => {
      if (sid === this.sessionId) {
        const info: DialogInfo = {
          type: String(params.type ?? "alert"),
          message: String(params.message ?? ""),
          url: String(params.url ?? "")
        };
        if (typeof params.defaultPrompt === "string") {
          info.defaultPrompt = params.defaultPrompt;
        }
        this.pendingDialog = info;
      }
    });
    this.cdp.on("Page.javascriptDialogClosed", (_params, sid) => {
      if (sid === this.sessionId) {
        this.pendingDialog = undefined;
      }
    });

    if (this.stealth !== false) {
      await applyCdpStealth(this.cdp, this.stealth, this.sessionId);
    }
    this.initialized = true;
  }

  async send<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>
  ): Promise<TResult> {
    return this.cdp.send<TResult>(method, params, this.sessionId);
  }

  private async sendToSession<TResult = unknown>(
    sessionId: string,
    method: string,
    params?: Record<string, unknown>
  ): Promise<TResult> {
    return this.cdp.send<TResult>(method, params, sessionId);
  }

  private async sendToFocused<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>
  ): Promise<TResult> {
    const sessionId = await this.resolveFocusedSessionId();
    return this.cdp.send<TResult>(method, params, sessionId);
  }

  private async resolveFocusedSessionId(): Promise<string> {
    if (this.focusedSessionId) {
      return this.focusedSessionId;
    }
    if (this.frameMap.size === 0) {
      await this.refreshFrameMap().catch(() => undefined);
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
      }).catch(() => undefined);

      const iframeObjectId = activeEval?.result?.objectId;
      if (!iframeObjectId) {
        break;
      }

      const described = await this.sendToSession<{
        node?: { backendNodeId?: number };
      }>(currentSessionId, "DOM.describeNode", { objectId: iframeObjectId }).catch(() => undefined);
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
        } catch {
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

  private resetFrameState(): void {
    this.lastSnapshot = undefined;
    this.mainFrameId = undefined;
    this.focusedSessionId = undefined;
    this.focusedElement = undefined;
    this.frameMap.clear();
  }

  async cdpCommand<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>
  ): Promise<TResult> {
    return this.send<TResult>(method, params);
  }

  async goto(url: string, options: { timeoutMs?: number; waitUntil?: "load" | "domcontentloaded" } = {}): Promise<void> {
    await this.init();
    await this.applyPermissionsForUrl(url);

    const timeoutMs = options.timeoutMs ?? 30_000;
    const waitEvent =
      options.waitUntil === "domcontentloaded"
        ? "Page.domContentEventFired"
        : "Page.loadEventFired";

    const loadPromise = this.cdp.waitForEvent(
      waitEvent,
      (_params, sid) => sid === this.sessionId,
      timeoutMs
    );

    const nav = await this.send<{ errorText?: string }>("Page.navigate", { url });
    if (nav.errorText) {
      throw new Error(`Navigation failed for ${url}: ${nav.errorText}`);
    }
    await loadPromise;
    this.resetFrameState();
  }

  async reload(timeoutMs = 30_000): Promise<void> {
    const loadPromise = this.cdp.waitForEvent(
      "Page.loadEventFired",
      (_params, sid) => sid === this.sessionId,
      timeoutMs
    );
    await this.send("Page.reload");
    await loadPromise;
    this.resetFrameState();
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
      try {
        const el = await this.resolveTarget(selector);
        if (state === "attached") {
          return;
        }
        const vis = await this.sendToSession<{ result?: { value?: boolean } }>(
          el.cdpSessionId,
          "Runtime.callFunctionOn",
          {
            objectId: el.objectId,
            returnByValue: true,
            functionDeclaration: `function() {
              const style = window.getComputedStyle(this);
              const r = this.getBoundingClientRect();
              return style.display !== "none" && style.visibility !== "hidden" && (r.width > 0 || r.height > 0);
            }`
          }
        );
        if (vis.result?.value) {
          return;
        }
      } catch {
        // Retry until visible/attached or timeout.
      }
      await this.waitForTimeout(50);
    }
    throw new Error(`Timed out (${timeoutMs}ms) waiting for selector (${state}): ${selector}`);
  }

  async waitForFunction<TArg = unknown>(
    fn: ((arg: TArg) => unknown) | string,
    arg?: TArg,
    options: { timeoutMs?: number; pollMs?: number } = {}
  ): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 15_000;
    const pollMs = options.pollMs ?? 50;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const ok = await this.evaluate<unknown>(fn as (a: unknown) => unknown, arg);
      if (ok) {
        return;
      }
      await this.waitForTimeout(pollMs);
    }
    throw new Error(`Timed out (${timeoutMs}ms) waiting for predicate`);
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
        } catch {
          // Cross-origin or detached transient frames may skip without aborting snapshot.
        }
      }
    }

    const buildOpts: { includeSemanticText?: boolean; rootAxNodeId?: string } = {};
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

  async boundingBox(target: string): Promise<BoundingBox | null> {
    try {
      const el = await this.resolveTarget(target);
      const coords = await this.computeElementCoordinates(el);
      return coords.box;
    } catch {
      return null;
    }
  }

  async click(target: string, options?: { clickCount?: number; button?: "left" | "right" | "middle" }): Promise<void> {
    const el = await this.resolveTarget(target);
    const coords = await this.scrollAndGetCoordinates(el);
    await this.dispatchMouseClickOnSession(
      coords.dispatchSessionId,
      coords.dispatchPoint.x,
      coords.dispatchPoint.y,
      options
    );
    this.focusedSessionId = el.cdpSessionId;
    this.focusedElement = el;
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
    }).catch(() => undefined);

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

    const res = await this.sendToSession<{ result: { value?: string[] } }>(
      el.cdpSessionId,
      "Runtime.callFunctionOn",
      {
        objectId: el.objectId,
        returnByValue: true,
        functionDeclaration: `function(specs) {
          const options = Array.from(this.options || []);
          const selected = [];
          for (const opt of options) {
            opt.selected = false;
          }
          for (const spec of specs) {
            let match = null;
            if (typeof spec.index === "number") {
              match = options[spec.index] || null;
            } else {
              match = options.find((o) =>
                (spec.value !== undefined && o.value === spec.value) ||
                (spec.label !== undefined && o.text.trim() === spec.label)
              ) || null;
            }
            if (match) {
              match.selected = true;
              selected.push(match.value);
            }
          }
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
          return selected;
        }`,
        arguments: [{ value: normalized }]
      }
    );

    return res.result.value ?? [];
  }

  async setInputFiles(target: string, files: string | readonly string[]): Promise<void> {
    const el = await this.resolveTarget(target);
    const fileList = Array.isArray(files) ? [...files] : [files];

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

  async waitForFileChooser(timeoutMs = 10_000): Promise<FileChooserHandle> {
    await this.send("Page.setInterceptFileChooserDialog", { enabled: true });
    const event = await this.cdp.waitForEvent<{ mode?: string; backendNodeId?: number }>(
      "Page.fileChooserOpened",
      (_p, sid) => sid === this.sessionId,
      timeoutMs
    );

    const handle: FileChooserHandle = {
      mode: event.params.mode ?? "selectSingle",
      setFiles: async (files) => {
        const list = Array.isArray(files) ? [...files] : [files];
        if (event.params.backendNodeId === undefined) {
          throw new Error("FileChooser opened without backendNodeId");
        }
        await this.send("DOM.setFileInputFiles", {
          backendNodeId: event.params.backendNodeId,
          files: list
        });
      }
    };
    if (event.params.backendNodeId !== undefined) {
      handle.backendNodeId = event.params.backendNodeId;
    }
    return handle;
  }

  async waitForDownload(
    trigger: () => Promise<void>,
    options: { timeoutMs?: number; saveAs?: string } = {}
  ): Promise<DownloadResult> {
    const timeoutMs = options.timeoutMs ?? 30_000;

    const beginPromise = this.cdp.waitForEvent<{
      guid: string;
      url: string;
      suggestedFilename: string;
    }>("Browser.downloadWillBegin", undefined, timeoutMs);

    await trigger();
    const { params: begin } = await beginPromise;

    const donePromise = this.cdp.waitForEvent<{
      guid: string;
      state: string;
      filePath?: string;
    }>(
      "Browser.downloadProgress",
      (p) => p.guid === begin.guid && (p.state === "completed" || p.state === "canceled"),
      timeoutMs
    );

    const { params: progress } = await donePromise;
    if (progress.state !== "completed") {
      throw new Error(`Download ${begin.guid} did not complete (state=${progress.state})`);
    }

    const filePath =
      progress.filePath ??
      (this.downloadDir
        ? path.join(this.downloadDir, begin.suggestedFilename)
        : begin.suggestedFilename);

    const result: DownloadResult = {
      guid: begin.guid,
      url: begin.url,
      suggestedFilename: begin.suggestedFilename,
      filePath,
      saveAs: async (destPath: string) => {
        await mkdir(path.dirname(destPath), { recursive: true });
        await copyFile(filePath, destPath);
        return destPath;
      }
    };

    if (options.saveAs) {
      await result.saveAs(options.saveAs);
    }
    return result;
  }

  async acceptDialog(promptText?: string): Promise<void> {
    const params: Record<string, unknown> = { accept: true };
    if (promptText !== undefined) {
      params.promptText = promptText;
    }
    await this.send("Page.handleJavaScriptDialog", params);
  }

  async dismissDialog(): Promise<void> {
    await this.send("Page.handleJavaScriptDialog", { accept: false });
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
    arg?: TArg
  ): Promise<TResult> {
    const expression =
      typeof fnOrExpression === "string"
        ? fnOrExpression
        : `(${fnOrExpression.toString()})(${arg === undefined ? "" : JSON.stringify(arg)})`;

    const res = await this.send<{
      result?: { value?: TResult; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true
    });

    if (res.exceptionDetails) {
      const detail =
        res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "Evaluation error";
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
        const body = await resp.text();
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
      await mkdir(path.dirname(options.saveAs), { recursive: true });
      await writeFile(options.saveAs, res.body, "utf8");
    }
    return res;
  }

  async close(): Promise<void> {
    await this.cdp.send("Target.closeTarget", { targetId: this.targetId });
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
    try {
      const origin = new URL(url).origin;
      const effectiveContextId =
        this.browserContextId && this.browserContextId !== "default"
          ? this.browserContextId
          : undefined;
      await this.permissionEngine.applyToOrigin(this.cdp, origin, effectiveContextId);
    } catch {
      // Invalid or non-origin URLs skip origin permission application cleanly.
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
        }).catch(() => undefined)
      : await this.sendToSession<{
          result?: { value?: { handled?: boolean; isSingleCharInput?: boolean } };
        }>(sessionId, "Runtime.evaluate", {
          returnByValue: true,
          expression: `(${pasteFn})()`
        }).catch(() => undefined);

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
    }).catch(() => undefined);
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

    const checkedSessions = new Set<string>();
    const lookupInSessions = async (sessions: readonly string[]): Promise<ResolvedElement | undefined> => {
      for (const sid of sessions) {
        if (checkedSessions.has(sid)) {
          continue;
        }
        checkedSessions.add(sid);
        const evalRes = await this.sendToSession<{
          result?: { objectId?: string };
          exceptionDetails?: { text?: string };
        }>(sid, "Runtime.evaluate", {
          expression: buildSelectorLookupExpression(target),
          returnByValue: false
        });

        const objectId = evalRes.result?.objectId;
        if (!objectId) {
          continue;
        }

        const described = await this.sendToSession<{
          node: { backendNodeId: number; frameId?: string };
        }>(sid, "DOM.describeNode", { objectId });
        const out: ResolvedElement = {
          backendDOMNodeId: described.node.backendNodeId,
          objectId,
          cdpSessionId: sid
        };
        if (described.node.frameId !== undefined) {
          out.frameId = described.node.frameId;
        }
        return out;
      }
      return undefined;
    };

    const initialSessions = [
      this.sessionId,
      ...[...this.oopifSessions.values()].map((entry) => entry.sessionId)
    ];
    const firstMatch = await lookupInSessions(initialSessions);
    if (firstMatch) {
      return firstMatch;
    }

    await this.refreshFrameMap().catch(() => undefined);
    const refreshedSessions = [...this.oopifSessions.values()].map((entry) => entry.sessionId);
    const secondMatch = await lookupInSessions(refreshedSessions);
    if (secondMatch) {
      return secondMatch;
    }

    throw new Error(`No element matched selector: ${target}`);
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
      })).catch(() => undefined);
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
      await this.refreshFrameMap().catch(() => undefined);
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
        } catch {
          // Ignore transient frame owner lookup failures while scrolling ancestors.
        }
      }
    }

    try {
      await this.sendToSession(el.cdpSessionId, "DOM.scrollIntoViewIfNeeded", {
        backendNodeId: el.backendDOMNodeId
      });
    } catch {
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
    }).catch(() => undefined);
  }

  private async computeElementCoordinates(el: ResolvedElement): Promise<ElementCoordinates> {
    const elFrameId = await this.ensureElementFrameId(el);
    if (elFrameId && (!this.mainFrameId || !this.frameMap.has(elFrameId))) {
      await this.refreshFrameMap().catch(() => undefined);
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
    } catch {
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
      } catch {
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
    } catch {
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
    } catch {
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
    await this.refreshFrameMap().catch(() => undefined);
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
    } catch {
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
        } catch {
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
    } catch {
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
      } catch {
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
    } catch {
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
      try { out.push(...root.querySelectorAll(sel)); } catch (_) {}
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
      const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
      const matches = [];
      let node;
      while ((node = walker.nextNode())) {
        const text = (node.textContent || "").trim().replace(/\\s+/g, " ");
        if (exact ? text === q : (text.toLowerCase().includes(q.toLowerCase()) && node.children.length === 0)) {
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
