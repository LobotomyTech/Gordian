import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChromeSourceProfile } from "../electron/contracts.js";
import {
  decryptChromiumPayload,
  deriveMacOsChromiumKey,
  readMacOsKeychainSecret,
  withSqliteSnapshot,
  type KeychainEntrySpec
} from "./cookie-import.js";
import type { SeedCookie } from "./isolation.js";

/**
 * Read-only access to a Chromium-family user profile (Chrome, Edge, Brave...) for import.
 * Nothing here writes into the source profile; databases are read from temporary copies.
 */

export type ChromeBrowserKind = ChromeSourceProfile["browser"];

export interface ChromeBrowserRoot {
  browser: ChromeBrowserKind;
  /** User-data directory that holds `Local State` and the profile directories. */
  root: string;
  keychain: readonly KeychainEntrySpec[];
}

export interface ChromeSavedLogin {
  origin: string;
  signonRealm: string;
  actionUrl: string;
  username: string;
  usernameElement: string;
  passwordElement: string;
  password: string;
}

/** Shape accepted by Electron's `session.cookies.set` (kept structural so this file stays Node-only). */
export interface ElectronCookieDetails {
  url: string;
  name: string;
  value: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: "unspecified" | "no_restriction" | "lax" | "strict";
  domain?: string;
  expirationDate?: number;
}

/** Waits for the user to answer the one-time macOS "allow access to Safe Storage" dialog. */
export const SAFE_STORAGE_KEYCHAIN_TIMEOUT_MS = 60_000;
const SAFE_STORAGE_ENV = "GORDIAN_SAFE_STORAGE_PASSWORD";
const PROFILE_DIR_PATTERN = /^(Default|Profile \d+)$/;
const NOT_IMPORTED_PREFS: ReadonlyArray<[string, string]> = [
  ["homepage", "Home page"],
  ["session", "Startup pages"],
  ["default_search_provider_data", "Search engine"],
  ["partition", "Page zoom"],
  ["download", "Download location"]
];

export function defaultChromeBrowserRoots(
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir()
): ChromeBrowserRoot[] {
  if (platform !== "darwin") {
    return [];
  }
  const support = path.join(home, "Library/Application Support");
  const chromeKeychain = [{ service: "Chrome Safe Storage", account: "Chrome" }];
  return [
    { browser: "chrome", root: path.join(support, "Google/Chrome"), keychain: chromeKeychain },
    { browser: "chrome-beta", root: path.join(support, "Google/Chrome Beta"), keychain: chromeKeychain },
    {
      browser: "chromium",
      root: path.join(support, "Chromium"),
      keychain: [{ service: "Chromium Safe Storage", account: "Chromium" }]
    },
    {
      browser: "edge",
      root: path.join(support, "Microsoft Edge"),
      keychain: [{ service: "Microsoft Edge Safe Storage", account: "Microsoft Edge" }]
    },
    {
      browser: "brave",
      root: path.join(support, "BraveSoftware/Brave-Browser"),
      keychain: [{ service: "Brave Safe Storage", account: "Brave" }]
    }
  ];
}

/** Lists profiles with their display names from `Local State` (e.g. `Profile 8` → `Siyu`). */
export async function listChromeSourceProfiles(
  roots: readonly ChromeBrowserRoot[] = defaultChromeBrowserRoots()
): Promise<ChromeSourceProfile[]> {
  const found: ChromeSourceProfile[] = [];
  const denied: string[] = [];
  for (const { browser, root } of roots) {
    if (!existsSync(root)) {
      continue;
    }
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch (err) {
      if (!isPermissionError(err)) {
        throw err;
      }
      denied.push(browser);
      continue;
    }
    const names = await readProfileDisplayNames(root);
    for (const entry of entries) {
      if (!entry.isDirectory() || !PROFILE_DIR_PATTERN.test(entry.name)) {
        continue;
      }
      found.push({
        dir: path.join(root, entry.name),
        directoryName: entry.name,
        displayName: names.get(entry.name) ?? entry.name,
        browser
      });
    }
  }
  if (denied.length > 0) {
    // An empty list would read as "Chrome isn't installed"; the real fix is a macOS permission.
    if (found.length === 0) {
      throw new SourceAccessDeniedError();
    }
    console.warn(`[gordian] No permission to read browser data for: ${denied.join(", ")}`);
  }
  return found;
}

/** macOS privacy protection (or file permissions) blocks reading the browser's data folder. */
export class SourceAccessDeniedError extends Error {
  constructor() {
    super(
      "Gordian isn't allowed to read your Chrome data. Turn on Gordian in System Settings > Privacy & Security > Full Disk Access, then try again."
    );
    this.name = "SourceAccessDeniedError";
  }
}

export function isPermissionError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === "EPERM" || code === "EACCES";
}

async function readProfileDisplayNames(root: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const localStatePath = path.join(root, "Local State");
  if (!existsSync(localStatePath)) {
    return names;
  }
  try {
    const parsed = JSON.parse(await readFile(localStatePath, "utf8")) as {
      profile?: { info_cache?: Record<string, { name?: string }> };
    };
    for (const [dir, info] of Object.entries(parsed.profile?.info_cache ?? {})) {
      if (info.name) {
        names.set(dir, info.name);
      }
    }
  } catch (err) {
    // A corrupt Local State only costs us friendly names; directory names still work.
    console.warn(`[gordian] Unreadable ${localStatePath}: ${(err as Error).message}`);
  }
  return names;
}

/**
 * Derives the AES key protecting the profile's cookies and passwords. On macOS the first read
 * may show a Keychain "allow access" dialog; the `security` call is time-boxed so it never hangs.
 */
export async function readSafeStorageKey(
  sourceDir: string,
  roots: readonly ChromeBrowserRoot[] = defaultChromeBrowserRoots()
): Promise<Buffer> {
  const override = process.env[SAFE_STORAGE_ENV];
  if (override !== undefined) {
    return deriveMacOsChromiumKey(override);
  }
  if (process.platform !== "darwin") {
    throw new Error(`Reading Chrome's key is supported on macOS only; set ${SAFE_STORAGE_ENV}.`);
  }
  const resolved = path.resolve(sourceDir);
  const owner = roots.find((r) => resolved.startsWith(`${path.resolve(r.root)}${path.sep}`));
  const candidates = owner?.keychain ?? [
    { service: "Chrome Safe Storage", account: "Chrome" },
    { service: "Chromium Safe Storage" }
  ];
  const secret = await readMacOsKeychainSecret(candidates, SAFE_STORAGE_KEYCHAIN_TIMEOUT_MS);
  return deriveMacOsChromiumKey(secret);
}

interface LoginRow {
  origin_url: string;
  action_url: string | null;
  username_element: string | null;
  username_value: string | null;
  password_element: string | null;
  password_value: Uint8Array | null;
  signon_realm: string;
}

/** Decrypts `Login Data`; never-save entries and non-web (android://) realms are skipped. */
export async function readChromeLogins(
  profileDir: string,
  key: Buffer
): Promise<{ logins: ChromeSavedLogin[]; skipped: number }> {
  const dbPath = path.join(profileDir, "Login Data");
  if (!existsSync(dbPath)) {
    return { logins: [], skipped: 0 };
  }
  const rows = await withSqliteSnapshot(dbPath, (db) =>
    db
      .prepare(
        "SELECT origin_url, action_url, username_element, username_value, password_element, password_value, signon_realm FROM logins WHERE blacklisted_by_user = 0"
      )
      .all() as unknown as LoginRow[]
  );
  const logins: ChromeSavedLogin[] = [];
  let skipped = 0;
  for (const row of rows) {
    const login = decodeLoginRow(row, key);
    if (login) {
      logins.push(login);
    } else {
      skipped += 1;
    }
  }
  return { logins, skipped };
}

function decodeLoginRow(row: LoginRow, key: Buffer): ChromeSavedLogin | undefined {
  let origin: string;
  try {
    origin = new URL(row.origin_url).origin;
  } catch {
    return undefined; // Malformed URL: nothing we could ever match a page against.
  }
  if (origin === "null" || !row.password_value || row.password_value.length === 0) {
    return undefined;
  }
  let password: string;
  try {
    password = decryptChromiumPayload(Buffer.from(row.password_value), key).toString("utf8");
  } catch {
    return undefined; // Encrypted with another key (e.g. synced from a different machine).
  }
  if (password.length === 0) {
    return undefined;
  }
  return {
    origin,
    signonRealm: row.signon_realm,
    actionUrl: row.action_url ?? "",
    username: row.username_value ?? "",
    usernameElement: row.username_element ?? "",
    passwordElement: row.password_element ?? "",
    password
  };
}

/** Counts URL entries across all bookmark roots (bar, other, mobile). */
export function countBookmarkUrls(bookmarks: unknown): number {
  const visit = (node: unknown): number => {
    if (!node || typeof node !== "object") {
      return 0;
    }
    const typed = node as { type?: string; children?: unknown[] };
    const own = typed.type === "url" ? 1 : 0;
    return own + (typed.children ?? []).reduce<number>((sum, child) => sum + visit(child), 0);
  };
  const roots = (bookmarks as { roots?: Record<string, unknown> } | null)?.roots ?? {};
  return Object.values(roots).reduce<number>((sum, root) => sum + visit(root), 0);
}

export interface ChromeSettingsSummary {
  acceptLanguages?: string;
  /** Friendly names of preferences present in the source that Gordian does not apply. */
  notImported: string[];
}

export async function readChromeSettings(profileDir: string): Promise<ChromeSettingsSummary> {
  const prefsPath = path.join(profileDir, "Preferences");
  if (!existsSync(prefsPath)) {
    return { notImported: [] };
  }
  const prefs = JSON.parse(await readFile(prefsPath, "utf8")) as Record<string, unknown> & {
    intl?: { accept_languages?: string };
  };
  const notImported = NOT_IMPORTED_PREFS.filter(([key]) => key in prefs).map(([, label]) => label);
  const acceptLanguages = prefs.intl?.accept_languages;
  return acceptLanguages ? { acceptLanguages, notImported } : { notImported };
}

const SAME_SITE_TO_ELECTRON: Record<string, ElectronCookieDetails["sameSite"]> = {
  None: "no_restriction",
  Lax: "lax",
  Strict: "strict"
};

/**
 * Maps a decrypted Chrome cookie to Electron's setter. A leading dot marks a domain cookie;
 * otherwise the domain is omitted so the cookie stays host-only. Cookies without an expiry stay
 * session cookies. Returns undefined for cookies that are already expired.
 */
export function toElectronCookie(
  cookie: SeedCookie,
  nowSeconds: number
): ElectronCookieDetails | undefined {
  if (cookie.expires !== undefined && cookie.expires <= nowSeconds) {
    return undefined;
  }
  const isDomainCookie = cookie.domain.startsWith(".");
  const host = isDomainCookie ? cookie.domain.slice(1) : cookie.domain;
  const cookiePath = cookie.path ?? "/";
  const secure = cookie.secure ?? false;
  return {
    url: `${secure ? "https" : "http"}://${host}${cookiePath}`,
    name: cookie.name,
    value: cookie.value,
    path: cookiePath,
    secure,
    httpOnly: cookie.httpOnly ?? false,
    sameSite: (cookie.sameSite && SAME_SITE_TO_ELECTRON[cookie.sameSite]) ?? "unspecified",
    ...(isDomainCookie ? { domain: cookie.domain } : {}),
    ...(cookie.expires !== undefined ? { expirationDate: cookie.expires } : {})
  };
}
