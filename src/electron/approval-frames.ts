import path from "node:path";
import { ipcMain, type IpcMainEvent, type WebContents } from "electron";
import { ApprovalError, type ApprovalCenter, type ApprovalContext } from "./approvals.js";
import type { ApprovalDecision } from "./contracts.js";
import { originOf, type DownloadTracker } from "./downloads.js";
import { PAGE_HOOKS_SOURCE } from "./approval-page-hooks.js";

/** Sent by tab-preload.cjs (top frame only) when any frame of the tab calls print(). */
export const PAGE_PRINT_CHANNEL = "gordian-page:print";
const PRINT_TITLE_CHARS = 80;
const PDF_NAME_CHARS = 100;
const MAX_PAGE_TITLE_CHARS = 1_000;
const FALLBACK_PDF_STEM = "page";
const UNSAFE_FILE_CHARS = /[\\/:*?"<>|\u0000-\u001f]+/g;
// Only frames: workers and other targets keep running without this session. Frames are not held
// at start: through Electron's debugger a held cross-origin frame never finishes loading after
// it is resumed. Interception lands a few ms after the frame starts, long before it can show a
// chooser (that needs a user gesture inside the frame).
const AUTO_ATTACH_PARAMS = {
  autoAttach: true,
  waitForDebuggerOnStart: false,
  flatten: true,
  filter: [{ type: "iframe", exclude: false }]
};
const CANCEL_EVENT_FUNCTION = "function () { this.dispatchEvent(new Event('cancel', { bubbles: true })); }";

export interface FrameHookHost {
  center: ApprovalCenter;
  downloads: DownloadTracker;
  context(tabId: string): ApprovalContext;
  /** Same rule as the tab's own file-chooser interception, applied to every new frame. */
  interceptsFileChooser(tabId: string): boolean;
}

interface AttachedToTargetParams {
  sessionId: string;
  targetInfo: { type: string };
}

interface PrintRequest {
  title: string;
  url: string;
  /** Origin of the frame that called print(), as reported by the browser for its message. */
  origin: string;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function pdfNameFor(title: string): string {
  const stem = clip(title.replace(UNSAFE_FILE_CHARS, "_").trim(), PDF_NAME_CHARS) || FALLBACK_PDF_STEM;
  return `${stem}.pdf`;
}

/** Title and URL come from the page; the URL is only kept when it matches the reported origin. */
function printRequestFrom(event: IpcMainEvent, message: unknown): PrintRequest {
  const raw = (message ?? {}) as { title?: unknown; url?: unknown; origin?: unknown };
  const origin = typeof raw.origin === "string" && raw.origin ? raw.origin : originOf(event.sender.getURL());
  const title = typeof raw.title === "string" ? clip(raw.title, MAX_PAGE_TITLE_CHARS) : "";
  const url = typeof raw.url === "string" && originOf(raw.url) === origin ? raw.url : origin;
  return { title, url, origin };
}

/**
 * Extends a tab's debugger session to cross-origin iframes (each is its own CDP target, so file
 * choosers there are otherwise not intercepted), installs the page hooks in every frame and turns
 * print() into a "print" approval.
 */
export class FrameHooks {
  private readonly childSessions = new Map<string, Set<string>>();
  private readonly tabByWebContents = new Map<number, string>();
  private readonly printing = new Set<string>();

  constructor(private readonly host: FrameHookHost) {
    ipcMain.on(PAGE_PRINT_CHANNEL, (event, message: unknown) => this.onPrint(event, message));
  }

  install(tabId: string, wc: WebContents): void {
    const webContentsId = wc.id;
    this.childSessions.set(tabId, new Set());
    this.tabByWebContents.set(webContentsId, tabId);
    wc.debugger.on("message", (_event, method, params) => {
      if (method === "Target.attachedToTarget") {
        this.onAttached(tabId, wc, params as AttachedToTargetParams);
      } else if (method === "Target.detachedFromTarget") {
        this.childSessions.get(tabId)?.delete((params as { sessionId: string }).sessionId);
      }
    });
    wc.once("destroyed", () => {
      this.childSessions.delete(tabId);
      this.tabByWebContents.delete(webContentsId);
      this.printing.delete(tabId);
    });
    this.prepareSession(tabId, wc, undefined);
  }

  sessionsOf(tabId: string): string[] {
    return [...(this.childSessions.get(tabId) ?? [])];
  }

  /** A cross-origin frame is its own target: it needs its own file-chooser interception. */
  private onAttached(tabId: string, wc: WebContents, params: AttachedToTargetParams): void {
    const { sessionId } = params;
    const sessions = this.childSessions.get(tabId);
    if (!sessions || params.targetInfo.type !== "iframe") {
      return;
    }
    sessions.add(sessionId);
    // Page.enable answers only after the frame navigates, so none of these are chained.
    void this.send(tabId, wc, "Page.enable", {}, sessionId);
    void this.send(tabId, wc, "Page.setInterceptFileChooserDialog", {
      enabled: this.host.interceptsFileChooser(tabId)
    }, sessionId);
    this.prepareSession(tabId, wc, sessionId);
  }

  /**
   * The hooks are a document-start script: no Runtime domain, so no console or binding traces.
   * Nested cross-origin frames are targets of the frame's session, not of the tab.
   */
  private prepareSession(tabId: string, wc: WebContents, sessionId: string | undefined): void {
    void this.send(tabId, wc, "Page.addScriptToEvaluateOnNewDocument", {
      source: PAGE_HOOKS_SOURCE,
      runImmediately: true
    }, sessionId);
    void this.send(tabId, wc, "Target.setAutoAttach", AUTO_ATTACH_PARAMS, sessionId);
  }

  /** Sends a command and logs failures; a closed tab or a frame that went away is not worth a warning. */
  private async send(
    tabId: string,
    wc: WebContents,
    method: string,
    params: Record<string, unknown>,
    sessionId: string | undefined
  ): Promise<void> {
    try {
      await wc.debugger.sendCommand(method, params, sessionId);
    } catch (err) {
      const frameGone = sessionId !== undefined && !this.childSessions.get(tabId)?.has(sessionId);
      if (!wc.isDestroyed() && !frameGone) {
        console.warn(`[approvals] ${method} failed for tab ${tabId}${sessionId ? " (frame)" : ""}:`, err);
      }
    }
  }

  /** One approval per tab at a time: a page calling print() in a loop does not flood the queue. */
  private onPrint(event: IpcMainEvent, message: unknown): void {
    const tabId = this.tabByWebContents.get(event.sender.id);
    // Only the top frame's preload relays print requests.
    if (!tabId || event.senderFrame?.parent || this.printing.has(tabId)) {
      return;
    }
    const wc = event.sender;
    const request = printRequestFrom(event, message);
    const context = this.host.context(tabId);
    this.printing.add(tabId);
    this.host.center.submit({
      kind: "print",
      context,
      origin: request.origin,
      title: `Print "${clip(request.title.trim() || request.url, PRINT_TITLE_CHARS)}"`,
      detail: { title: request.title, url: request.url },
      validate: (decision) => {
        if (decision.savePath !== undefined && !path.isAbsolute(decision.savePath)) {
          throw new ApprovalError(400, "savePath must be an absolute path");
        }
      },
      apply: (decision) => {
        if (decision.decision === "deny" || wc.isDestroyed()) {
          this.printing.delete(tabId);
          if (decision.decision === "allow") {
            throw new ApprovalError(410, "The tab was closed");
          }
          return;
        }
        void this.printToFile(tabId, wc, context, request, decision).finally(() => this.printing.delete(tabId));
      }
    });
  }

  private async printToFile(
    tabId: string,
    wc: WebContents,
    context: ApprovalContext,
    request: PrintRequest,
    decision: ApprovalDecision
  ): Promise<void> {
    try {
      const pdf = await wc.printToPDF({});
      const fileName = pdfNameFor(request.title.trim() || wc.getTitle());
      await this.host.downloads.saveGenerated(context, { url: request.url, fileName }, pdf, decision.savePath);
    } catch (err) {
      console.warn(`[approvals] Printing tab ${tabId} to PDF failed:`, err);
    }
  }
}

/** Tells the page a file chooser was dismissed, as Chrome does when the user cancels the panel. */
export async function dispatchFileChooserCancel(
  wc: WebContents,
  backendNodeId: number,
  sessionId: string | undefined
): Promise<void> {
  const { object } = (await wc.debugger.sendCommand("DOM.resolveNode", { backendNodeId }, sessionId)) as {
    object: { objectId?: string };
  };
  if (!object.objectId) {
    return;
  }
  try {
    await wc.debugger.sendCommand(
      "Runtime.callFunctionOn",
      { objectId: object.objectId, functionDeclaration: CANCEL_EVENT_FUNCTION },
      sessionId
    );
  } finally {
    await wc.debugger.sendCommand("Runtime.releaseObject", { objectId: object.objectId }, sessionId);
  }
}
