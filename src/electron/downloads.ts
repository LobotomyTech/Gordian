import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { copyFile, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DownloadItem, Session, WebContents } from "electron";
import { ApprovalError, type ApprovalCenter, type ApprovalContext } from "./approvals.js";
import type { DownloadInfo } from "./contracts.js";

export const DOWNLOADS_DIR_NAME = "downloads";
const MAX_TRACKED_DOWNLOADS = 500;
const FALLBACK_FILE_NAME = "download";

export interface ApprovalLookup {
  tabId?: string;
  webContents?: WebContents | null;
  partition?: string;
}

/** Engine-side facts the approval sources need to attribute a request to a tab/space/profile. */
export interface ApprovalHost {
  contextFor(lookup: ApprovalLookup): ApprovalContext;
}

export function originOf(rawUrl: string | undefined): string {
  if (!rawUrl) {
    return "";
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin === "null" ? `${parsed.protocol}//${parsed.host}` : parsed.origin;
  } catch {
    // Not a URL (e.g. empty opener); the raw string still identifies the source.
    return rawUrl;
  }
}

function safeSegment(value: string): string {
  return value.replace(/[^\w.-]+/g, "_") || "_";
}

/** Profiles and agent TaskSpaces never share a download folder. */
export function downloadDirFor(stateDir: string, context: ApprovalContext): string {
  const base = path.join(stateDir, DOWNLOADS_DIR_NAME, safeSegment(context.profileId));
  return context.spaceId ? path.join(base, safeSegment(context.spaceId)) : base;
}

async function moveFile(from: string, to: string): Promise<void> {
  await mkdir(path.dirname(to), { recursive: true });
  try {
    await rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") {
      throw err;
    }
    await copyFile(from, to);
    await unlink(from);
  }
}

/** Saves every download without a native save panel and asks first when the policy says so. */
export class DownloadTracker {
  private readonly downloads = new Map<string, DownloadInfo>();
  private readonly reservedPaths = new Set<string>();

  constructor(
    private readonly center: ApprovalCenter,
    private readonly host: ApprovalHost,
    private readonly stateDir: string
  ) {}

  attachSession(partition: string, ses: Session): void {
    ses.on("will-download", (_event, item, webContents) => {
      try {
        this.track(item, this.host.contextFor({ webContents, partition }), webContents);
      } catch (err) {
        // Without a save path Electron would open a native save panel; cancel instead.
        console.error(`[downloads] Cannot track ${item.getFilename()}, cancelling:`, err);
        item.cancel();
      }
    });
  }

  list(filter: { spaceId?: string; tabId?: string } = {}): DownloadInfo[] {
    return [...this.downloads.values()]
      .filter(
        (info) =>
          (filter.spaceId === undefined || info.spaceId === filter.spaceId) &&
          (filter.tabId === undefined || info.tabId === filter.tabId)
      )
      .map((info) => ({ ...info }));
  }

  /**
   * Stores a file the browser produced itself (a printed page) and lists it like a finished
   * download, so agents find it through the same API.
   */
  async saveGenerated(
    context: ApprovalContext,
    source: { url: string; fileName: string },
    content: Uint8Array,
    requestedPath?: string
  ): Promise<DownloadInfo> {
    const dir = downloadDirFor(this.stateDir, context);
    await mkdir(requestedPath ? path.dirname(requestedPath) : dir, { recursive: true });
    const savePath = requestedPath ?? this.reservePath(dir, source.fileName);
    try {
      await writeFile(savePath, content);
    } finally {
      this.reservedPaths.delete(savePath);
    }
    const now = new Date().toISOString();
    const info: DownloadInfo = {
      id: `dl_${randomUUID().slice(0, 8)}`,
      url: source.url,
      fileName: path.basename(savePath),
      savePath,
      state: "completed",
      receivedBytes: content.length,
      totalBytes: content.length,
      tabId: context.tabId,
      spaceId: context.spaceId,
      profileId: context.profileId,
      startedAt: now,
      endedAt: now
    };
    this.remember(info);
    return info;
  }

  private track(item: DownloadItem, context: ApprovalContext, webContents: WebContents | null): void {
    const dir = downloadDirFor(this.stateDir, context);
    // setSavePath must happen synchronously inside will-download or Electron shows a save panel.
    mkdirSync(dir, { recursive: true });
    const savePath = this.reservePath(dir, item.getFilename());
    item.setSavePath(savePath);

    const info: DownloadInfo = {
      id: `dl_${randomUUID().slice(0, 8)}`,
      url: item.getURL(),
      fileName: path.basename(savePath),
      savePath,
      state: "progressing",
      receivedBytes: 0,
      totalBytes: item.getTotalBytes(),
      tabId: context.tabId,
      spaceId: context.spaceId,
      profileId: context.profileId,
      startedAt: new Date().toISOString(),
      endedAt: null
    };
    this.remember(info);
    const target = { requestedPath: undefined as string | undefined };
    this.followProgress(item, info, target);

    const pending = this.center.submit({
      kind: "download",
      context,
      origin: originOf(webContents && !webContents.isDestroyed() ? webContents.getURL() : item.getURL()),
      title: `Allow file download: ${info.fileName}`,
      detail: {
        downloadId: info.id,
        fileName: info.fileName,
        totalBytes: info.totalBytes,
        mimeType: item.getMimeType()
      },
      validate: (decision) => {
        if (decision.savePath !== undefined && !path.isAbsolute(decision.savePath)) {
          throw new ApprovalError(400, "savePath must be an absolute path");
        }
      },
      apply: (decision) => this.applyDecision(item, info, target, decision)
    });
    if (pending) {
      item.pause();
      info.state = "pending-approval";
    }
  }

  private applyDecision(
    item: DownloadItem,
    info: DownloadInfo,
    target: { requestedPath: string | undefined },
    decision: { decision: "allow" | "deny"; savePath?: string }
  ): void {
    if (item.getState() !== "progressing") {
      throw new ApprovalError(410, `Download is already ${item.getState()}`);
    }
    if (decision.decision === "deny") {
      item.cancel();
      return;
    }
    target.requestedPath = decision.savePath;
    info.state = "progressing";
    if (item.isPaused()) {
      item.resume();
    }
  }

  private followProgress(
    item: DownloadItem,
    info: DownloadInfo,
    target: { requestedPath: string | undefined }
  ): void {
    item.on("updated", (_event, state) => {
      info.receivedBytes = item.getReceivedBytes();
      info.totalBytes = item.getTotalBytes();
      if (state === "interrupted") {
        info.state = "interrupted";
      }
    });
    item.once("done", (_event, state) => {
      this.reservedPaths.delete(info.savePath);
      info.receivedBytes = item.getReceivedBytes();
      info.state = state === "completed" ? "completed" : state === "cancelled" ? "cancelled" : "interrupted";
      info.endedAt = new Date().toISOString();
      this.center.dropWhere((approval) => approval.detail.downloadId === info.id);
      if (state === "completed" && target.requestedPath && target.requestedPath !== info.savePath) {
        void this.relocate(info, target.requestedPath);
      }
    });
  }

  private async relocate(info: DownloadInfo, requestedPath: string): Promise<void> {
    try {
      await moveFile(info.savePath, requestedPath);
      info.savePath = requestedPath;
      info.fileName = path.basename(requestedPath);
    } catch (err) {
      console.warn(`[downloads] Kept ${info.savePath}; moving to ${requestedPath} failed:`, err);
    }
  }

  private reservePath(dir: string, suggested: string): string {
    const name = path.basename(suggested || FALLBACK_FILE_NAME) || FALLBACK_FILE_NAME;
    const ext = path.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    let candidate = path.join(dir, name);
    for (let n = 1; existsSync(candidate) || this.reservedPaths.has(candidate); n += 1) {
      candidate = path.join(dir, `${stem} (${n})${ext}`);
    }
    this.reservedPaths.add(candidate);
    return candidate;
  }

  private remember(info: DownloadInfo): void {
    this.downloads.set(info.id, info);
    if (this.downloads.size <= MAX_TRACKED_DOWNLOADS) {
      return;
    }
    for (const [id, old] of this.downloads) {
      if (old.endedAt !== null) {
        this.downloads.delete(id);
        return;
      }
    }
  }
}
