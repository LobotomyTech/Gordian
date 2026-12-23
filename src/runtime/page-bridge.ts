import { stat } from "node:fs/promises";
import path from "node:path";
import { ControlApiError, type GordianDaemon } from "../daemon/daemon.js";
import type { ApprovalDecision, ApprovalKind, DownloadInfo, PendingApproval } from "../electron/contracts.js";

/**
 * Page-level errors and the bridge to the desktop app's approvals/downloads routes. Electron
 * handles downloads, file choosers and (for sessions that did not witness them) JS dialogs in
 * the main process, so the page talks to those through the control API instead of CDP.
 */

export interface DialogInfo {
  type: string;
  message: string;
  defaultPrompt?: string;
  url: string;
}

export class DialogOpenError extends Error {
  constructor(readonly dialog: DialogInfo) {
    super(
      `A ${dialog.type} dialog is open ("${dialog.message}"). Accept or dismiss it first ` +
        "(page.acceptDialog()/dismissDialog() or `gordian dialog accept|dismiss`)."
    );
    this.name = "DialogOpenError";
  }
}

export class PageCrashedError extends Error {
  constructor(label: string) {
    super(`Page ${label} crashed. Call reload() or goto() to load it again.`);
    this.name = "PageCrashedError";
  }
}

export class PageClosedError extends Error {
  constructor(label: string, detail = "the tab was closed") {
    super(`Page ${label} is no longer available: ${detail}.`);
    this.name = "PageClosedError";
  }
}

export class SelectorSyntaxError extends Error {
  constructor(selector: string, detail: string) {
    super(`Invalid selector "${selector}": ${detail}`);
    this.name = "SelectorSyntaxError";
  }
}

export interface PageControlBridge {
  tabId: string;
  daemon: Pick<GordianDaemon, "controlRequest">;
}

const HTTP_NOT_FOUND = 404;
const HTTP_REQUEST_TIMEOUT = 408;
const DOWNLOAD_POLL_MS = 150;

/** Pending approvals for this tab, or [] when the app predates the approvals routes. */
export async function listTabApprovals(bridge: PageControlBridge, kind: ApprovalKind): Promise<PendingApproval[]> {
  try {
    const res = await bridge.daemon.controlRequest<{ approvals: PendingApproval[] }>(
      "GET",
      `/v1/approvals?tabId=${encodeURIComponent(bridge.tabId)}`
    );
    return res.approvals.filter((a) => a.kind === kind);
  } catch (err) {
    if (err instanceof ControlApiError && err.status === HTTP_NOT_FOUND) {
      return [];
    }
    throw err;
  }
}

export async function resolveApproval(
  bridge: PageControlBridge,
  id: string,
  decision: ApprovalDecision
): Promise<void> {
  await bridge.daemon.controlRequest("POST", `/v1/approvals/${encodeURIComponent(id)}/resolve`, {
    ...decision,
    by: "agent"
  });
}

/** Long-polls for the next approval of `kind` on this tab; undefined on timeout or abort. */
export async function waitForTabApproval(
  bridge: PageControlBridge,
  kind: ApprovalKind,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<PendingApproval | undefined> {
  try {
    const res = await bridge.daemon.controlRequest<{ approval: PendingApproval }>(
      "POST",
      "/v1/approvals/wait",
      { tabId: bridge.tabId, kind, timeoutMs },
      { longPollMs: timeoutMs, ...(signal ? { signal } : {}) }
    );
    return res.approval;
  } catch (err) {
    if (signal?.aborted) return undefined;
    if (err instanceof ControlApiError && (err.status === HTTP_REQUEST_TIMEOUT || err.status === HTTP_NOT_FOUND)) {
      return undefined;
    }
    throw err;
  }
}

export function dialogFromApproval(approval: PendingApproval): DialogInfo {
  const info: DialogInfo = {
    type: String(approval.detail.type ?? approval.detail.dialogType ?? "dialog"),
    message: String(approval.detail.message ?? approval.title),
    url: approval.origin
  };
  if (typeof approval.detail.defaultPrompt === "string") {
    info.defaultPrompt = approval.detail.defaultPrompt;
  }
  return info;
}

export async function resolveExistingFiles(files: readonly string[]): Promise<string[]> {
  const resolved = files.map((f) => path.resolve(f));
  for (const file of resolved) {
    let isFile = false;
    try {
      isFile = (await stat(file)).isFile();
    } catch (err) {
      throw new Error(`File not found: ${file} (${(err as NodeJS.ErrnoException).code ?? "unreadable"})`);
    }
    if (!isFile) {
      throw new Error(`Not a file: ${file}`);
    }
  }
  return resolved;
}

export interface FileChooserApproval {
  mode: string;
  setFiles(files: string | readonly string[]): Promise<void>;
  cancel(): Promise<void>;
}

export async function waitForFileChooserApproval(
  bridge: PageControlBridge,
  timeoutMs: number
): Promise<FileChooserApproval> {
  const approval = await waitForTabApproval(bridge, "file-chooser", timeoutMs);
  if (!approval) {
    throw new Error(`No file chooser opened within ${timeoutMs}ms.`);
  }
  return {
    mode: String(approval.detail.mode ?? (approval.detail.multiple ? "selectMultiple" : "selectSingle")),
    setFiles: async (files) => {
      const list = await resolveExistingFiles(Array.isArray(files) ? files : [files as string]);
      await resolveApproval(bridge, approval.id, { decision: "allow", files: list });
    },
    cancel: () => resolveApproval(bridge, approval.id, { decision: "deny" })
  };
}

async function listTabDownloads(bridge: PageControlBridge): Promise<DownloadInfo[]> {
  const res = await bridge.daemon.controlRequest<{ downloads: DownloadInfo[] }>(
    "GET",
    `/v1/downloads?tabId=${encodeURIComponent(bridge.tabId)}`
  );
  return res.downloads;
}

/**
 * Snapshots this tab's downloads before `trigger` so only a new one counts, approves it when it
 * is held for a decision (unless `approve: false`), and resolves once it completes.
 */
export async function waitForTabDownload(
  bridge: PageControlBridge,
  trigger: () => Promise<void>,
  options: { timeoutMs: number; saveAs?: string; approve?: boolean }
): Promise<DownloadInfo> {
  const known = new Set((await listTabDownloads(bridge)).map((d) => d.id));
  const approved = new Set<string>();
  await trigger();
  const deadline = Date.now() + options.timeoutMs;
  while (Date.now() < deadline) {
    const fresh = (await listTabDownloads(bridge)).find((d) => !known.has(d.id));
    if (fresh?.state === "completed") return fresh;
    if (fresh?.state === "cancelled" || fresh?.state === "interrupted") {
      throw new Error(`Download of ${fresh.fileName} did not complete (${fresh.state}).`);
    }
    if ((!fresh || fresh.state === "pending-approval") && options.approve !== false) {
      for (const approval of await listTabApprovals(bridge, "download")) {
        if (approved.has(approval.id)) continue;
        approved.add(approval.id);
        await resolveApproval(bridge, approval.id, {
          decision: "allow",
          ...(options.saveAs !== undefined ? { savePath: path.resolve(options.saveAs) } : {})
        });
      }
    }
    await new Promise((r) => setTimeout(r, DOWNLOAD_POLL_MS));
  }
  throw new Error(`No download finished within ${options.timeoutMs}ms.`);
}
