/**
 * Cross-module contracts shared by the Electron engine, control API, CLI, MCP server and the
 * browser UI. Each feature module implements its side; the engine wires them together.
 */

/* ------------------------------------------------------------------ */
/* Human-confirmation queue ("Pending Approvals")                      */
/* ------------------------------------------------------------------ */

export type ApprovalKind =
  | "download"
  | "permission"
  | "dialog"
  | "file-chooser"
  | "basic-auth"
  | "certificate"
  | "beforeunload"
  | "external-protocol"
  | "print"
  | "device"
  | "client-certificate";

/** What happens to a new request of a given kind before anyone looks at it. */
export type ApprovalPolicyAction = "ask" | "allow" | "deny";

export interface ApprovalPolicy {
  /** Per-kind default for pages owned by an agent TaskSpace. */
  agent: Record<ApprovalKind, ApprovalPolicyAction>;
  /** Per-kind default for pages the human is browsing (no TaskSpace or ownership "human"). */
  human: Record<ApprovalKind, ApprovalPolicyAction>;
  /** Pending items auto-resolve with "deny" after this many ms (0 = never). */
  timeoutMs: number;
}

export interface PendingApproval {
  id: string;
  kind: ApprovalKind;
  /** Short, user-facing sentence, e.g. `Allow file download: Client_47.0.16.0.zip`. */
  title: string;
  origin: string;
  tabId: string | null;
  spaceId: string | null;
  profileId: string;
  /** Kind-specific, non-secret facts (file name, permission name, dialog type/message, realm...). */
  detail: Record<string, string | number | boolean | null>;
  createdAt: string;
  expiresAt: string | null;
}

export interface ApprovalDecision {
  decision: "allow" | "deny";
  /** dialog: prompt() text. device: the PIN when Bluetooth pairing asks for one. */
  promptText?: string;
  /** file-chooser: absolute paths to provide. */
  files?: string[];
  /** download: absolute target path (defaults to the profile/task download dir). */
  savePath?: string;
  /** basic-auth: credentials are passed through to Chromium and never logged or stored. */
  username?: string;
  password?: string;
  /** device: id from `detail.devices` of the chooser (Bluetooth, HID, serial, USB). */
  deviceId?: string;
  /** client-certificate: fingerprint from `detail.certificates`. */
  certificateFingerprint?: string;
}

export interface ResolvedApproval extends PendingApproval {
  decision: "allow" | "deny";
  resolvedBy: "policy" | "agent" | "human" | "timeout";
  resolvedAt: string;
}

export interface ApprovalCenterApi {
  list(filter?: { spaceId?: string; tabId?: string }): PendingApproval[];
  history(limit?: number): ResolvedApproval[];
  resolve(id: string, decision: ApprovalDecision, by: "agent" | "human"): ResolvedApproval;
  /** Resolves when an approval matching the filter is pending (or immediately if one exists). */
  waitFor(
    filter: { spaceId?: string; tabId?: string; kind?: ApprovalKind },
    timeoutMs: number
  ): Promise<PendingApproval>;
  getPolicy(): ApprovalPolicy;
  setPolicy(patch: Partial<ApprovalPolicy>): Promise<ApprovalPolicy>;
  /** Fires on any add/resolve so the UI can refresh. */
  onChange(listener: () => void): () => void;
}

/* ------------------------------------------------------------------ */
/* Import from Chrome                                                  */
/* ------------------------------------------------------------------ */

export interface ChromeSourceProfile {
  /** Absolute profile directory, e.g. ~/Library/Application Support/Google/Chrome/Profile 8 */
  dir: string;
  /** Directory name, e.g. "Profile 8". */
  directoryName: string;
  displayName: string;
  email?: string;
  lastUsed: boolean;
  /** Missing counts indicate unreadable data, not an empty profile. */
  visits?: number;
  bookmarks?: number;
  bookmarkError?: "denied" | "encrypted" | "invalid";
  extensions: number;
  browser: "chrome" | "chrome-beta" | "chromium" | "edge" | "brave";
}

export const IMPORT_ITEMS = ["cookies", "extensions", "passwords", "bookmarks", "history"] as const;
export type ImportItem = typeof IMPORT_ITEMS[number];

export interface ImportRequest {
  sourceDir: string;
  /** Existing Gordian profile id, or omit and pass newProfileName to create an isolated profile. */
  targetProfileId?: string;
  newProfileName?: string;
  items: ImportItem[];
}

export interface ImportReport {
  targetProfileId: string;
  /** Counts only; never values. */
  cookies?: { imported: number; skipped: number; domains: number };
  extensions?: { loaded: Array<{ id: string; name: string }>; skipped: Array<{ id: string; reason: string }> };
  passwords?: { imported: number; skipped: number };
  history?: { imported: number };
  bookmarks?: { imported: number };
  /** Storage (localStorage/IndexedDB) copied alongside cookies. */
  storage?: { copied: boolean; reason?: string };
  /** Imported with "bookmarks": preferences that were applied vs. present but not applied. */
  settings?: { imported: string[]; notImported: string[] };
  warnings: string[];
}

export interface SavedLoginSummary {
  origin: string;
  username: string;
}

export interface ChromeImporterApi {
  listSourceProfiles(): Promise<ChromeSourceProfile[]>;
  importFromChrome(request: ImportRequest): Promise<ImportReport>;
  /** Origins + usernames only. */
  listSavedLogins(profileId: string, origin?: string): Promise<SavedLoginSummary[]>;
  /** Fills the saved login for the tab's origin into the page without returning the password. */
  fillSavedLogin(tabId: string, options?: { username?: string }): Promise<{ filled: boolean; username?: string }>;
}

/* ------------------------------------------------------------------ */
/* Background / unattended operation                                   */
/* ------------------------------------------------------------------ */

export interface BackgroundSettings {
  /** Keep running with the window hidden; closing the window hides instead of quitting. */
  runInBackground: boolean;
}

export interface BackgroundControllerApi {
  get(): BackgroundSettings;
  set(patch: Partial<BackgroundSettings>): Promise<BackgroundSettings>;
}

/* ------------------------------------------------------------------ */
/* Downloads                                                           */
/* ------------------------------------------------------------------ */

export interface DownloadInfo {
  id: string;
  url: string;
  fileName: string;
  savePath: string;
  state: "pending-approval" | "progressing" | "completed" | "cancelled" | "interrupted";
  receivedBytes: number;
  totalBytes: number;
  tabId: string | null;
  spaceId: string | null;
  profileId: string;
  startedAt: string;
  endedAt: string | null;
}
