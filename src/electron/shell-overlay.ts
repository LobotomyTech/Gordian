import path from "node:path";
import { WebContentsView, type BrowserWindow, type WebContents } from "electron";

/**
 * Popovers that must float above page WebContentsViews (HTML in the shell window is always painted
 * underneath child views). One transparent view is kept loaded and attached only while a popover is open.
 */
export type OverlayKind = "profile" | "extensions" | "approval";

export interface OverlayAnchor {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OverlayRequest {
  kind: OverlayKind;
  /** Bounding box of the toolbar control the popover hangs from, in window coordinates. */
  anchor: OverlayAnchor;
  approvalId?: string;
  /** Profile menu: start with the "New Isolated Profile" name field open. */
  focusNewProfile?: boolean;
}

export const OVERLAY_SHOW_CHANNEL = "gordian:overlay:show";
export const OVERLAY_HIDE_CHANNEL = "gordian:overlay:hide";
export const OVERLAY_CHANGED_CHANNEL = "gordian:overlay:changed";

/** The approval bubble only covers its own box so the page stays usable; width includes the shadow gutter. */
const BUBBLE_VIEW_WIDTH = 368;
const BUBBLE_INITIAL_HEIGHT = 168;
const BUBBLE_MAX_HEIGHT = 400;
/** Space left of the anchor so the bubble's shadow is not clipped by the view edge. */
const BUBBLE_GUTTER = 12;
const TRANSPARENT = "#00000000";

export class ShellOverlay {
  private readonly window: BrowserWindow;
  private readonly htmlPath: string;
  private readonly view: WebContentsView;
  private current: OverlayRequest | null = null;
  private bubbleHeight = BUBBLE_INITIAL_HEIGHT;

  constructor(window: BrowserWindow, rendererDir: string, preloadPath: string) {
    this.window = window;
    this.htmlPath = path.join(rendererDir, "overlay.html");
    this.view = new WebContentsView({
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false
      }
    });
    this.view.setBackgroundColor(TRANSPARENT);
    window.on("resize", () => this.layout());
    // Menus close when the person switches apps, like any native popup; approval bubbles persist.
    window.on("blur", () => {
      if (this.current && this.current.kind !== "approval") {
        this.close();
      }
    });
    // A detached view is not torn down with the window, so release it explicitly.
    window.once("closed", () => {
      if (!this.view.webContents.isDestroyed()) {
        this.view.webContents.close();
      }
    });
  }

  async load(): Promise<void> {
    await this.view.webContents.loadFile(this.htmlPath);
  }

  get webContents(): WebContents {
    return this.view.webContents;
  }

  getCurrent(): OverlayRequest | null {
    return this.current;
  }

  open(request: OverlayRequest): void {
    if (this.window.isDestroyed()) {
      return;
    }
    this.current = request;
    if (request.kind === "approval") {
      this.bubbleHeight = BUBBLE_INITIAL_HEIGHT;
    }
    this.window.contentView.addChildView(this.view);
    this.layout();
    this.view.webContents.send(OVERLAY_SHOW_CHANNEL, request);
    // Menus take keyboard focus so Esc and arrow keys reach them; a bubble must not pull focus from typing.
    if (request.kind !== "approval") {
      this.view.webContents.focus();
    }
    this.notifyShell();
  }

  /** Closes the overlay; with `kind`, only if that popover is the one showing. */
  close(kind?: OverlayKind): void {
    if (!this.current || (kind && this.current.kind !== kind)) {
      return;
    }
    const wasMenu = this.current.kind !== "approval";
    this.current = null;
    if (!this.window.isDestroyed()) {
      this.window.contentView.removeChildView(this.view);
      if (wasMenu) {
        this.window.webContents.focus();
      }
    }
    if (!this.view.webContents.isDestroyed()) {
      this.view.webContents.send(OVERLAY_HIDE_CHANNEL);
    }
    this.notifyShell();
  }

  /** Keeps the overlay on top after the engine re-orders page views. */
  raise(): void {
    if (this.current && !this.window.isDestroyed()) {
      this.window.contentView.addChildView(this.view);
    }
  }

  setBubbleHeight(height: number): void {
    if (!Number.isFinite(height) || height <= 0) {
      return;
    }
    this.bubbleHeight = Math.min(Math.ceil(height), BUBBLE_MAX_HEIGHT);
    this.layout();
  }

  private layout(): void {
    if (!this.current || this.window.isDestroyed()) {
      return;
    }
    const [width = 0, height = 0] = this.window.getContentSize();
    if (this.current.kind !== "approval") {
      this.view.setBounds({ x: 0, y: 0, width, height });
      return;
    }
    const { anchor } = this.current;
    const x = Math.max(0, Math.min(anchor.x - BUBBLE_GUTTER, width - BUBBLE_VIEW_WIDTH));
    this.view.setBounds({
      x,
      y: anchor.y + anchor.height,
      width: BUBBLE_VIEW_WIDTH,
      height: this.bubbleHeight
    });
  }

  private notifyShell(): void {
    if (this.window.isDestroyed()) {
      return;
    }
    const current = this.current
      ? { kind: this.current.kind, approvalId: this.current.approvalId ?? null }
      : null;
    this.window.webContents.send(OVERLAY_CHANGED_CHANNEL, current);
  }
}
