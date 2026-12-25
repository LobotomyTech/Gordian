import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { app, type Session, type WebContents } from "electron";
import {
  SourceAccessDeniedError,
  defaultChromeBrowserRoots,
  isPermissionError,
  listChromeSourceProfiles,
  readChromeLogins,
  readChromeSettings,
  readSafeStorageKey,
  type ChromeBrowserRoot
} from "../context/chrome-source.js";
import { IMPORT_ITEMS } from "./contracts.js";
import { importChromeBookmarks, readImportedBookmarks, type BookmarkPage } from "../context/chrome-bookmarks.js";
import { importChromeHistory, readChromeHistory, type HistoryPage } from "../context/chrome-history.js";
import { importCookies } from "./import-cookies.js";
import { scanProfileExtensions } from "../context/profile-store.js";
import type {
  ChromeImporterApi,
  ChromeSourceProfile,
  ImportItem,
  ImportReport,
  ImportRequest,
  SavedLoginSummary
} from "./contracts.js";
import { MAX_PROFILE_ID_LENGTH, sanitizeProfileId, type ProfileManager } from "./profile-manager.js";
import {
  LOGIN_FILL_WORLD_ID,
  buildLoginFillScript,
  decryptSavedPassword,
  pickSavedLogin,
  readSavedLogins,
  storeSavedLogins
} from "./saved-logins.js";
import type { ProfileInfo } from "./types.js";

export class ImportServiceError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "ImportServiceError";
  }
}

export interface ImportServiceDeps {
  stateDir: string;
  profiles: ProfileManager;
  /** Returns the configured session for a partition (creating it on first use). */
  openSession(partition: string): Session;
  isSessionOpen(partition: string): boolean;
  getTab(tabId: string): { webContents: WebContents; profileId: string } | undefined;
  onProfilesChanged(): void;
  browserRoots?: readonly ChromeBrowserRoot[];
}

interface LoadedExtension {
  id: string;
  name: string;
  version: string;
}

interface ExtensionLoadResult {
  loaded: Map<string, LoadedExtension>;
  skipped: Map<string, string>;
}

const SITE_STORAGE_DIRS = ["Local Storage", "IndexedDB"] as const;
/** Chrome's per-install signature data; Chromium refuses unpacked extensions containing it. */
const EXTENSION_SKIP_ENTRIES = new Set(["_metadata"]);
const LEVELDB_LOCK_FILE = "LOCK";
const PERSIST_PREFIX = "persist:";
const EXTENSIONS_DIR = "extensions";
const SETTINGS_FILE = "settings.json";
const HTTP_FORBIDDEN = 403;

export class ChromeImportService implements ChromeImporterApi {
  private readonly deps: ImportServiceDeps;
  private readonly roots: readonly ChromeBrowserRoot[];
  /** Electron forgets extensions on restart and per load call, so loads are serialised per profile. */
  private readonly extensionLoads = new Map<string, Promise<ExtensionLoadResult>>();
  private readonly loadedExtensions = new Map<string, Map<string, LoadedExtension>>();

  constructor(deps: ImportServiceDeps) {
    this.deps = deps;
    this.roots = deps.browserRoots ?? defaultChromeBrowserRoots();
  }

  async listSourceProfiles(): Promise<ChromeSourceProfile[]> {
    try {
      return await listChromeSourceProfiles(this.roots);
    } catch (err) {
      throw err instanceof SourceAccessDeniedError ? new ImportServiceError(err.message, HTTP_FORBIDDEN) : err;
    }
  }

  async importFromChrome(request: ImportRequest): Promise<ImportReport> {
    const items = await validateImportRequest(request);
    const profile = await this.resolveTargetProfile(request);
    const report: ImportReport = { targetProfileId: profile.id, warnings: [] };
    const key = await this.readKeyIfNeeded(request.sourceDir, items, report.warnings);

    // Site data must land on disk before Chromium opens this profile's storage.
    if (items.has("cookies")) {
      try {
        report.storage = await this.copySiteStorage(request.sourceDir, profile);
      } catch {
        const reason = "Some site data couldn't be copied. Close Chrome before trying again.";
        report.storage = { copied: false, reason };
        report.warnings.push(reason);
      }
      if (key) {
        try {
          report.cookies = await importCookies(request.sourceDir, key, this.deps.openSession(profile.partition), report.warnings);
        } catch (err) {
          report.warnings.push(isPermissionError(err) ? new SourceAccessDeniedError().message :
            "Couldn't import cookies. Close Chrome and try importing cookies again.");
        }
      }
    }
    if (items.has("history")) {
      try {
        report.history = { imported: await importChromeHistory(request.sourceDir, this.profileDir(profile.id)) };
      } catch (err) {
        report.warnings.push(isPermissionError(err) ? new SourceAccessDeniedError().message :
          "Couldn't read browsing history. Close Chrome and try importing history again.");
      }
    }
    if (items.has("extensions")) {
      report.extensions = await this.importExtensions(request.sourceDir, profile.id, this.deps.openSession(profile.partition));
    }
    if (items.has("passwords") && key) {
      report.passwords = await this.importPasswords(request.sourceDir, key, profile.id, report.warnings);
    }
    if (items.has("bookmarks")) {
      await this.importBookmarksAndSettings(request.sourceDir, profile.id, this.deps.openSession(profile.partition), report);
    }
    console.info(
      `[gordian] Chrome import into "${profile.id}": cookies=${report.cookies?.imported ?? "-"} ` +
        `extensions=${report.extensions?.loaded.length ?? "-"} passwords=${report.passwords?.imported ?? "-"} ` +
        `history=${report.history?.imported ?? "-"} bookmarks=${report.bookmarks?.imported ?? "-"} storage=${report.storage?.copied ?? "-"}`
    );
    return report;
  }

  historyForSession(sender: Session, query: string, offset: number): HistoryPage {
    const owner = this.sessionOwner(sender);
    return owner ? readChromeHistory(this.profileDir(owner.id), query, offset) : { visits: [], hasMore: false };
  }

  async bookmarksForSession(sender: Session, query: string, offset: number): Promise<BookmarkPage> {
    const owner = this.sessionOwner(sender);
    return owner ? readImportedBookmarks(this.profileDir(owner.id), query, offset) : { items: [], hasMore: false };
  }

  // A background settings tab must never read the foreground profile's data.
  private sessionOwner(sender: Session): ProfileInfo | undefined {
    return this.deps.profiles.list().find(({ partition }) =>
      this.deps.isSessionOpen(partition) && this.deps.openSession(partition) === sender
    );
  }

  async listSavedLogins(profileId: string, origin?: string): Promise<SavedLoginSummary[]> {
    this.requireProfile(profileId);
    const wanted = origin === undefined ? undefined : parseOrigin(origin);
    if (wanted === null) {
      throw new ImportServiceError(`Invalid origin: ${origin}`, 400);
    }
    const records = await readSavedLogins(this.profileDir(profileId));
    return records
      .filter((r) => wanted === undefined || r.origin === wanted)
      .map((r) => ({ origin: r.origin, username: r.username }));
  }

  async fillSavedLogin(
    tabId: string,
    options: { username?: string } = {}
  ): Promise<{ filled: boolean; username?: string }> {
    const tab = this.deps.getTab(tabId);
    if (!tab) {
      throw new ImportServiceError(`Tab not found: ${tabId}`, 404);
    }
    const origin = parseOrigin(tab.webContents.getURL());
    if (!origin) {
      return { filled: false };
    }
    const records = await readSavedLogins(this.profileDir(tab.profileId));
    const record = pickSavedLogin(records, origin, options.username);
    if (!record) {
      return { filled: false };
    }
    const script = buildLoginFillScript({
      origin,
      username: record.username,
      password: await decryptSavedPassword(record),
      usernameElement: record.usernameElement,
      passwordElement: record.passwordElement
    });
    let filled: unknown;
    try {
      filled = await tab.webContents.executeJavaScriptInIsolatedWorld(LOGIN_FILL_WORLD_ID, [{ code: script }]);
    } catch (err) {
      // Only the message is surfaced: the script text carries the credential.
      throw new Error(`Couldn't fill the sign-in form: ${(err as Error).message}`);
    }
    return filled === true ? { filled: true, username: record.username } : { filled: false };
  }

  /** Extensions currently loaded in the profile's session (empty until the profile is opened). */
  listExtensions(profileId: string): LoadedExtension[] {
    const profile = this.requireProfile(profileId);
    if (!this.deps.isSessionOpen(profile.partition)) {
      return [];
    }
    return this.deps
      .openSession(profile.partition)
      .extensions.getAllExtensions()
      .map((e) => ({ id: e.id, name: e.name, version: e.version }));
  }

  /** Called whenever the engine configures a session: re-applies imported settings and extensions. */
  attachSession(partition: string, ses: Session): void {
    if (!partition.startsWith(PERSIST_PREFIX)) {
      return;
    }
    const profileId = partition.slice(PERSIST_PREFIX.length);
    this.applySavedSettings(profileId, ses).catch((err: unknown) => {
      console.warn(`[gordian] Couldn't apply imported settings for "${profileId}": ${(err as Error).message}`);
    });
    this.loadProfileExtensions(profileId, ses).then(
      (result) => {
        for (const [dirId, reason] of result.skipped) {
          console.warn(`[gordian] Extension ${dirId} not loaded in "${profileId}": ${reason}`);
        }
      },
      (err: unknown) => {
        console.warn(`[gordian] Couldn't load extensions for "${profileId}": ${(err as Error).message}`);
      }
    );
  }

  private profileDir(profileId: string): string {
    return path.join(this.deps.stateDir, "profiles", profileId);
  }

  private requireProfile(profileId: string): ProfileInfo {
    const profile = this.deps.profiles.get(profileId);
    if (!profile) {
      throw new ImportServiceError(`Profile not found: ${profileId}`, 404);
    }
    return profile;
  }

  private async resolveTargetProfile(request: ImportRequest): Promise<ProfileInfo> {
    if (request.targetProfileId) {
      return this.requireProfile(request.targetProfileId);
    }
    const name = request.newProfileName?.trim();
    if (!name) {
      throw new ImportServiceError("Pass targetProfileId or newProfileName.", 400);
    }
    // A new import must not merge into an existing partition, even for a source named Default.
    const base = /[a-z0-9_]/i.test(name) ? sanitizeProfileId(name) : "chrome";
    let id = base;
    let displayName = name;
    let suffix = 1;
    while (this.deps.profiles.get(id) || existsSync(this.profileDir(id)) ||
           existsSync(path.join(app.getPath("userData"), "Partitions", id))) {
      const tail = `-${++suffix}`;
      id = base.slice(0, MAX_PROFILE_ID_LENGTH - tail.length) + tail;
      displayName = `${name} (${suffix})`;
    }
    const profile = await this.deps.profiles.ensureProfile(id, displayName);
    this.deps.onProfilesChanged();
    return profile;
  }

  private async readKeyIfNeeded(
    sourceDir: string,
    items: ReadonlySet<ImportItem>,
    warnings: string[]
  ): Promise<Buffer | undefined> {
    if (!items.has("cookies") && !items.has("passwords")) {
      return undefined;
    }
    try {
      return await readSafeStorageKey(sourceDir, this.roots);
    } catch {
      warnings.push("Couldn't unlock sign-ins. Allow access to Chrome in Keychain and try again.");
      return undefined;
    }
  }

  private async copySiteStorage(sourceDir: string, profile: ProfileInfo): Promise<{ copied: boolean; reason?: string }> {
    if (this.deps.isSessionOpen(profile.partition)) {
      return { copied: false, reason: "Site data can only be imported into a profile that hasn't been opened yet." };
    }
    const present = SITE_STORAGE_DIRS.filter((dir) => existsSync(path.join(sourceDir, dir)));
    if (present.length === 0) {
      return { copied: false, reason: "The Chrome profile has no site data." };
    }
    // Electron stores `persist:<name>` under <userData>/Partitions/<name>.
    const targetDir = path.join(app.getPath("userData"), "Partitions", profile.partition.slice(PERSIST_PREFIX.length));
    if (SITE_STORAGE_DIRS.some((dir) => existsSync(path.join(targetDir, dir)))) {
      return { copied: false, reason: "This profile already has its own site data." };
    }
    for (const dir of present) {
      await cp(path.join(sourceDir, dir), path.join(targetDir, dir), {
        recursive: true,
        filter: (src) => path.basename(src) !== LEVELDB_LOCK_FILE
      });
    }
    return { copied: true };
  }

  private async importExtensions(
    sourceDir: string,
    profileId: string,
    ses: Session
  ): Promise<NonNullable<ImportReport["extensions"]>> {
    const discovered = await scanProfileExtensions(sourceDir);
    const destRoot = path.join(this.profileDir(profileId), EXTENSIONS_DIR);
    await mkdir(destRoot, { recursive: true });
    const skipped: Array<{ id: string; reason: string }> = [];
    for (const ext of discovered) {
      const dest = path.join(destRoot, ext.id);
      try {
        await rm(dest, { recursive: true, force: true });
        await cp(ext.unpackedPath, dest, {
          recursive: true,
          filter: (src) => !(path.dirname(src) === ext.unpackedPath && EXTENSION_SKIP_ENTRIES.has(path.basename(src)))
        });
      } catch (err) {
        skipped.push({ id: ext.id, reason: `Couldn't copy the extension: ${(err as Error).message}` });
      }
    }
    const result = await this.loadProfileExtensions(profileId, ses);
    const loaded: Array<{ id: string; name: string }> = [];
    for (const ext of discovered) {
      const hit = result.loaded.get(ext.id);
      const reason = result.skipped.get(ext.id);
      if (hit) {
        loaded.push({ id: hit.id, name: hit.name });
      } else if (reason && !skipped.some((s) => s.id === ext.id)) {
        skipped.push({ id: ext.id, reason });
      }
    }
    return { loaded, skipped };
  }

  private loadProfileExtensions(profileId: string, ses: Session): Promise<ExtensionLoadResult> {
    const run = (): Promise<ExtensionLoadResult> => this.loadExtensionsNow(profileId, ses);
    const previous = this.extensionLoads.get(profileId);
    // Run after any in-flight load regardless of its outcome; that caller already saw its error.
    const next = previous ? previous.then(run, run) : run();
    this.extensionLoads.set(profileId, next);
    return next;
  }

  private async loadExtensionsNow(profileId: string, ses: Session): Promise<ExtensionLoadResult> {
    const result: ExtensionLoadResult = { loaded: new Map(), skipped: new Map() };
    const root = path.join(this.profileDir(profileId), EXTENSIONS_DIR);
    if (!existsSync(root)) {
      return result;
    }
    const known = this.loadedExtensions.get(profileId) ?? new Map<string, LoadedExtension>();
    this.loadedExtensions.set(profileId, known);
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const already = known.get(entry.name);
      if (already) {
        result.loaded.set(entry.name, already);
        continue;
      }
      try {
        const ext = await ses.extensions.loadExtension(path.join(root, entry.name));
        const info = { id: ext.id, name: ext.name, version: ext.version };
        known.set(entry.name, info);
        result.loaded.set(entry.name, info);
      } catch (err) {
        // Electron implements only part of chrome.*; an unsupported extension is a skip, not a failure.
        result.skipped.set(entry.name, (err as Error).message.split("\n")[0] ?? "Unsupported extension");
      }
    }
    return result;
  }

  private async importPasswords(
    sourceDir: string,
    key: Buffer,
    profileId: string,
    warnings: string[]
  ): Promise<{ imported: number; skipped: number }> {
    const { logins, skipped } = await readChromeLogins(sourceDir, key);
    try {
      const imported = await storeSavedLogins(this.profileDir(profileId), logins);
      return { imported, skipped };
    } catch (err) {
      warnings.push((err as Error).message);
      return { imported: 0, skipped: skipped + logins.length };
    }
  }

  private async importBookmarksAndSettings(
    sourceDir: string,
    profileId: string,
    ses: Session,
    report: ImportReport
  ): Promise<void> {
    const profileDir = this.profileDir(profileId);
    try {
      const result = await importChromeBookmarks(sourceDir, profileDir);
      if ("imported" in result) report.bookmarks = result;
      else if (result.error === "denied") report.warnings.push(new SourceAccessDeniedError().message);
      else if (result.error === "encrypted") report.warnings.push("Gordian can't import encrypted bookmarks yet.");
      else report.warnings.push("Couldn't read bookmarks. Close Chrome and try again.");
    } catch {
      report.warnings.push("Couldn't save bookmarks. Check the available disk space and try again.");
    }

    try {
      const settings = await readChromeSettings(sourceDir);
      const applied: string[] = [];
      if (settings.acceptLanguages) {
        const saved = { acceptLanguages: settings.acceptLanguages };
        await mkdir(profileDir, { recursive: true });
        await writeFile(path.join(profileDir, SETTINGS_FILE), JSON.stringify(saved, null, 2), "utf8");
        ses.setUserAgent(ses.getUserAgent(), settings.acceptLanguages);
        applied.push("Preferred languages");
      }
      report.settings = { imported: applied, notImported: settings.notImported };
    } catch {
      // A malformed Preferences file must not mask the bookmark result or expose JSON fragments.
      report.warnings.push("Couldn't import Chrome settings.");
    }
  }

  private async applySavedSettings(profileId: string, ses: Session): Promise<void> {
    const settingsPath = path.join(this.profileDir(profileId), SETTINGS_FILE);
    if (!existsSync(settingsPath)) {
      return;
    }
    const saved = JSON.parse(await readFile(settingsPath, "utf8")) as { acceptLanguages?: string };
    if (saved.acceptLanguages) {
      ses.setUserAgent(ses.getUserAgent(), saved.acceptLanguages);
    }
  }
}

async function validateImportRequest(request: ImportRequest): Promise<ReadonlySet<ImportItem>> {
  if (typeof request.sourceDir !== "string" || request.sourceDir.length === 0) {
    throw new ImportServiceError("Missing required field: sourceDir", 400);
  }
  const isDir = await stat(request.sourceDir).then(
    (s) => s.isDirectory(),
    (err: unknown) => {
      if (isPermissionError(err)) {
        throw new ImportServiceError(new SourceAccessDeniedError().message, HTTP_FORBIDDEN);
      }
      return false;
    }
  );
  if (!isDir) {
    throw new ImportServiceError(`Chrome profile folder not found: ${request.sourceDir}`, 400);
  }
  if (!Array.isArray(request.items) || request.items.length === 0) {
    throw new ImportServiceError("Choose at least one item to import.", 400);
  }
  const unknown = request.items.filter((item) => !IMPORT_ITEMS.includes(item));
  if (unknown.length > 0) {
    throw new ImportServiceError(`Unknown import items: ${unknown.join(", ")}`, 400);
  }
  return new Set(request.items);
}

function parseOrigin(raw: string): string | null {
  try {
    const origin = new URL(raw).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null; // Not a URL (e.g. empty about:blank state): nothing can match it.
  }
}
