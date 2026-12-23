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

/**
 * Where an approval popover sits: `anchor` hangs a bubble under a toolbar control; `page` centres a
 * dialog (page message, sign-in) at the top of the page area, the anchor being the browser frame.
 */
export type OverlayPlacement = "anchor" | "page";

export interface OverlayRequest {
  kind: OverlayKind;
  /** Bounding box of the toolbar control the popover hangs from, in window coordinates. */
  anchor: OverlayAnchor;
  approvalId?: string;
  placement?: OverlayPlacement;
  /** Profile menu: start with the "New Isolated Profile" name field open. */
  focusNewProfile?: boolean;
}

export const OVERLAY_SHOW_CHANNEL = "gordian:overlay:show";
export const OVERLAY_HIDE_CHANNEL = "gordian:overlay:hide";
export const OVERLAY_CHANGED_CHANNEL = "gordian:overlay:changed";

/** The approval bubble only covers its own box so the page stays usable; width includes the shadow gutter. */
const BUBBLE_VIEW_WIDTH = 368;
const BUBBLE_INITIAL_HEIGHT = 168;
const BUBBLE_MAX_HEIGHT = 480;
/** Space left of the anchor so the bubble's shadow is not clipped by the view edge. */
const BUBBLE_GUTTER = 12;
/** Page dialogs are 448px wide like Chrome's, plus the shadow gutter on both sides. */
const DIALOG_VIEW_WIDTH = 448 + BUBBLE_GUTTER * 2;
const TRANSPARENT = "#00000000";

export class ShellOverlay {
  private readonly window: BrowserWindow;
  private readonly htmlPath: string;
  private readonly view: WebContentsView;
  private current: OverlayRequest | null = null;
  private bubbleHeight = BUBBLE_INITIAL_HEIGHT;
  private readonly focusPage: () => void;

  /** `focusPage` hands keyboard focus back to the visible page once a page dialog is answered. */
  constructor(window: BrowserWindow, rendererDir: string, preloadPath: string, focusPage: () => void) {
    this.window = window;
    this.focusPage = focusPage;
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
    // Focus is only taken while Gordian is the active app, so it is handed over when the person comes back.
    window.on("focus", () => {
      if (this.current && takesFocus(this.current)) {
        this.view.webContents.focus();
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
    // Menus and page dialogs take keyboard focus (Esc, Enter, arrows); a bubble must not pull focus from typing.
    // Never while another app is in front: focusing a view must not bring Gordian forward.
    if (takesFocus(request) && this.window.isFocused()) {
      this.view.webContents.focus();
    }
    this.notifyShell();
  }

  /** Closes the overlay; with `kind`, only if that popover is the one showing. */
  close(kind?: OverlayKind): void {
    if (!this.current || (kind && this.current.kind !== kind)) {
      return;
    }
    const closing = this.current;
    this.current = null;
    if (!this.window.isDestroyed()) {
      this.window.contentView.removeChildView(this.view);
      if (closing.kind !== "approval") {
        this.window.webContents.focus();
      } else if (closing.placement === "page" && this.window.isFocused()) {
        this.focusPage();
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
    if (this.current.placement === "page") {
      // Centred on the live window width, so resizing keeps the dialog in the middle.
      this.view.setBounds({
        x: Math.max(0, Math.round((width - DIALOG_VIEW_WIDTH) / 2)),
        y: anchor.y + anchor.height,
        width: Math.min(DIALOG_VIEW_WIDTH, width),
        height: this.bubbleHeight
      });
      return;
    }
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

function takesFocus(request: OverlayRequest): boolean {
  return request.kind !== "approval" || request.placement === "page";
}
