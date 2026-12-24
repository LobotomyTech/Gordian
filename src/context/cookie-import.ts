import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { CdpClient } from "../daemon/types.js";
import type { SeedCookie } from "./isolation.js";
import type { LocalBrowserSource } from "./profile-store.js";

const execFileAsync = promisify(execFile);

const CHROMIUM_SALT = "saltysalt";
const CHROMIUM_ITERATIONS = 1003;
const CHROMIUM_KEY_LENGTH = 16;
const CHROMIUM_IV = Buffer.alloc(16, 0x20);
const WEBKIT_EPOCH_OFFSET_SECONDS = 11_644_473_600;
const SQLITE_SIDE_FILE_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

export interface KeychainEntrySpec {
  service: string;
  account?: string;
}

export const KEYCHAIN_SERVICE_CANDIDATES: Record<LocalBrowserSource, readonly KeychainEntrySpec[]> = {
  chrome: [{ service: "Chrome Safe Storage", account: "Chrome" }],
  ego: [
    { service: "ego safe storage", account: "ego" },
    { service: "ego Safe Storage" }
  ],
  custom: [
    { service: "Chromium Safe Storage" },
    { service: "Chrome Safe Storage", account: "Chrome" }
  ]
};

export interface CookieDecryptionStats {
  totalRows: number;
  decryptedCount: number;
  skippedCount: number;
}

export interface DecryptedCookiesResult {
  cookies: SeedCookie[];
  stats: CookieDecryptionStats;
}

interface SqliteCookieRow {
  top_frame_site_key: string;
  host_key: string;
  name: string;
  value: string;
  path: string;
  expires_utc: number | bigint;
  is_secure: number | bigint;
  is_httponly: number | bigint;
  samesite: number | bigint;
  encrypted_value: Uint8Array | Buffer | null;
}

/**
 * Derive Chromium's AES-128-CBC key from a macOS Keychain Safe Storage secret.
 */
export function deriveMacOsChromiumKey(safeStorageSecret: string): Buffer {
  return crypto.pbkdf2Sync(
    safeStorageSecret,
    CHROMIUM_SALT,
    CHROMIUM_ITERATIONS,
    CHROMIUM_KEY_LENGTH,
    "sha1"
  );
}

/**
 * Decrypt a Chromium "v10"/"v11" Safe Storage blob (cookies, saved passwords).
 * Unprefixed blobs predate encryption and are returned unchanged.
 */
export function decryptChromiumPayload(raw: Buffer, key: Buffer): Buffer {
  const prefix = raw.subarray(0, 3).toString("utf8");
  if (prefix !== "v10" && prefix !== "v11") {
    return raw;
  }
  const ciphertext = raw.subarray(3);
  if (ciphertext.length === 0) {
    return Buffer.alloc(0);
  }
  const decipher = crypto.createDecipheriv("aes-128-cbc", key, CHROMIUM_IV);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Open a temporary copy of a Chromium SQLite database (plus its WAL/journal side files) so a
 * running browser's locks and in-flight writes never affect, or get affected by, the reader.
 */
export async function withSqliteSnapshot<T>(
  dbPath: string,
  read: (db: DatabaseSync) => T
): Promise<T> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gordian-sqlite-"));
  try {
    const tmpDb = path.join(tmpDir, path.basename(dbPath));
    await cp(dbPath, tmpDb, { force: true });
    for (const suffix of SQLITE_SIDE_FILE_SUFFIXES) {
      if (existsSync(`${dbPath}${suffix}`)) {
        await cp(`${dbPath}${suffix}`, `${tmpDb}${suffix}`, { force: true });
      }
    }
    // Read-write on the private copy: SQLite must be able to roll back a hot journal.
    const db = new DatabaseSync(tmpDb);
    try {
      return read(db);
    } finally {
      db.close();
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Decrypt a single Chromium cookie row, supporting both legacy v10/v11 payloads
 * and Chrome >= 130 payloads prefixed with SHA-256(host_key).
 */
export function decryptChromiumCookieValue(params: {
  encryptedValue: Uint8Array | Buffer | null;
  plainValue?: string;
  hostKey: string;
  key: Buffer;
}): string {
  if (params.plainValue && params.plainValue.length > 0) {
    return params.plainValue;
  }
  if (!params.encryptedValue || params.encryptedValue.length === 0) {
    return "";
  }

  const raw = Buffer.isBuffer(params.encryptedValue)
    ? params.encryptedValue
    : Buffer.from(params.encryptedValue);

  let decrypted = decryptChromiumPayload(raw, params.key);

  const domainHash = crypto.createHash("sha256").update(params.hostKey).digest();
  if (decrypted.length >= 32 && decrypted.subarray(0, 32).equals(domainHash)) {
    decrypted = decrypted.subarray(32);
  }

  return decrypted.toString("utf8");
}

/**
 * Query macOS Keychain for the browser's Safe Storage password without ever logging it.
 */
export async function readMacOsKeychainSecret(
  candidates: readonly KeychainEntrySpec[],
  timeoutMs = 15_000
): Promise<string> {
  let lastReason = "No matching Keychain item found";
  let timeoutReason: string | undefined;

  for (const candidate of candidates) {
    const args = ["find-generic-password", "-s", candidate.service];
    if (candidate.account) {
      args.push("-a", candidate.account);
    }
    args.push("-w");

    try {
      const { stdout } = await execFileAsync("security", args, {
        timeout: timeoutMs,
        encoding: "utf8"
      });
      const secret = stdout.replace(/\r?\n$/, "");
      if (secret.length > 0) {
        return secret;
      }
    } catch (err) {
      const code = (err as { code?: string | number; killed?: boolean })?.code;
      const killed = (err as { killed?: boolean })?.killed;
      if (killed || code === "ETIMEDOUT") {
        timeoutReason = `Timed out waiting for macOS Keychain authorization on "${candidate.service}". Click "Always Allow" in the Keychain dialog or pass GORDIAN_SAFE_STORAGE_PASSWORD.`;
        lastReason = timeoutReason;
      } else {
        lastReason = `Unable to read macOS Keychain item "${candidate.service}" (grant Keychain access or check item existence).`;
      }
    }
  }

  throw new Error(timeoutReason ?? lastReason);
}

/**
 * Copy a Chromium Cookies SQLite file into a temporary directory, read & decrypt rows,
 * and convert them into CDP-ready `SeedCookie` objects.
 */
export async function readDecryptedCookiesFromProfile(options: {
  profileDir: string;
  source: LocalBrowserSource;
  safeStoragePassword?: string;
  keychainCandidates?: readonly KeychainEntrySpec[];
  keychainTimeoutMs?: number;
  platform?: NodeJS.Platform;
}): Promise<DecryptedCookiesResult> {
  const cookiesPath = path.join(options.profileDir, "Cookies");
  if (!existsSync(cookiesPath)) {
    throw new Error(`Cookies database not found at ${cookiesPath}`);
  }

  const platform = options.platform ?? process.platform;
  let secret = options.safeStoragePassword ?? process.env.GORDIAN_SAFE_STORAGE_PASSWORD;
  if (secret === undefined) {
    if (platform !== "darwin") {
      throw new Error(
        "Automatic Safe Storage Keychain decryption is currently implemented for macOS (darwin); provide safeStoragePassword explicitly on other platforms."
      );
    }
    const candidates = options.keychainCandidates ?? KEYCHAIN_SERVICE_CANDIDATES[options.source];
    secret = await readMacOsKeychainSecret(candidates, options.keychainTimeoutMs ?? 15_000);
  }

  return readCookiesDatabase(cookiesPath, deriveMacOsChromiumKey(secret));
}

/** Reads and decrypts a Chromium `Cookies` database with an already-derived Safe Storage key. */
export async function readCookiesDatabase(
  cookiesPath: string,
  key: Buffer
): Promise<DecryptedCookiesResult> {
  const rows = await withSqliteSnapshot(cookiesPath, (db) => {
    const hasPartition = db.prepare("PRAGMA table_info(cookies)").all().some((row) => row.name === "top_frame_site_key");
    const partition = hasPartition ? "top_frame_site_key" : "'' AS top_frame_site_key";
    const stmt = db.prepare(
      `SELECT host_key, name, value, path, expires_utc, is_secure, is_httponly, samesite, encrypted_value, ${partition} FROM cookies`
    );
    // WebKit timestamps (microseconds since 1601) exceed Number.MAX_SAFE_INTEGER.
    stmt.setReadBigInts(true);
    return stmt.all() as unknown as SqliteCookieRow[];
  });

  const cookies: SeedCookie[] = [];
  let skippedCount = 0;

  for (const row of rows) {
    // SeedCookie has no partition key. Flattening a third-party cookie could replace a first-party sign-in.
    if (row.top_frame_site_key) {
      skippedCount += 1;
      continue;
    }
    try {
      const value = decryptChromiumCookieValue({
        encryptedValue: row.encrypted_value,
        plainValue: row.value,
        hostKey: row.host_key,
        key
      });

      const cookie: SeedCookie = {
        name: row.name,
        value,
        domain: row.host_key,
        path: row.path || "/",
        secure: Boolean(row.is_secure),
        httpOnly: Boolean(row.is_httponly)
      };

      const sameSite = mapChromiumSameSite(Number(row.samesite));
      if (sameSite !== undefined) {
        cookie.sameSite = sameSite;
      }

      const expires = webkitTimestampToUnixSeconds(row.expires_utc);
      if (expires !== undefined) {
        cookie.expires = expires;
      }

      cookies.push(cookie);
    } catch {
      skippedCount += 1;
    }
  }

  return {
    cookies,
    stats: {
      totalRows: rows.length,
      decryptedCount: cookies.length,
      skippedCount
    }
  };
}

/**
 * Inject cookies into an active page session (`Network.setCookies`) or an isolated
 * `BrowserContext` (`Storage.setCookies`). Falls back to per-cookie injection if a
 * bulk batch contains an individually rejected cookie (e.g. strict `__Host-` rule).
 */
export async function injectCookiesViaCdp(
  cdp: CdpClient,
  cookies: readonly SeedCookie[],
  options: { sessionId?: string; browserContextId?: string } = {}
): Promise<number> {
  if (cookies.length === 0) {
    return 0;
  }

  const normalized = cookies
    .filter((c) => c.name.length > 0 && c.domain.length > 0)
    .map((c) => {
      const param: Record<string, unknown> = {
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path ?? "/"
      };
      if (c.secure !== undefined) param.secure = c.secure;
      if (c.httpOnly !== undefined) param.httpOnly = c.httpOnly;
      if (c.sameSite !== undefined) param.sameSite = c.sameSite;
      if (c.expires !== undefined && Number.isFinite(c.expires) && c.expires > 0) {
        param.expires = c.expires;
      }
      return param;
    });

  if (normalized.length === 0) {
    return 0;
  }

  const sendBatch = async (batch: Record<string, unknown>[]): Promise<void> => {
    if (options.sessionId !== undefined) {
      await cdp.send("Network.setCookies", { cookies: batch }, options.sessionId);
      return;
    }
    const params: Record<string, unknown> = { cookies: batch };
    if (options.browserContextId !== undefined) {
      params.browserContextId = options.browserContextId;
    }
    await cdp.send("Storage.setCookies", params);
  };

  try {
    await sendBatch(normalized);
    return normalized.length;
  } catch {
    let injected = 0;
    for (const item of normalized) {
      try {
        await sendBatch([item]);
        injected += 1;
      } catch {
        // Skip individually rejected cookie without failing the whole profile seed.
      }
    }
    return injected;
  }
}

/**
 * Export cookies from a running CDP browser or page session into `SeedCookie[]`.
 */
export async function exportCookiesFromRunningCdp(
  cdp: CdpClient,
  options: { sessionId?: string; browserContextId?: string } = {}
): Promise<SeedCookie[]> {
  if (options.sessionId !== undefined) {
    const res = await cdp.send<{ cookies: SeedCookie[] }>(
      "Network.getAllCookies",
      undefined,
      options.sessionId
    );
    return res.cookies ?? [];
  }

  const params: Record<string, unknown> = {};
  if (options.browserContextId !== undefined) {
    params.browserContextId = options.browserContextId;
  }
  const res = await cdp.send<{ cookies: SeedCookie[] }>("Storage.getCookies", params);
  return res.cookies ?? [];
}

function mapChromiumSameSite(code: number): SeedCookie["sameSite"] | undefined {
  switch (code) {
    case 0:
      return "None";
    case 1:
      return "Lax";
    case 2:
      return "Strict";
    default:
      return undefined;
  }
}

function webkitTimestampToUnixSeconds(raw: number | bigint): number | undefined {
  if (typeof raw === "bigint") {
    if (raw <= 0n) {
      return undefined;
    }
    const unixSeconds = Number(raw / 1_000_000n - BigInt(WEBKIT_EPOCH_OFFSET_SECONDS));
    return unixSeconds > 0 ? unixSeconds : undefined;
  }
  if (!Number.isFinite(raw) || raw <= 0) {
    return undefined;
  }
  const unixSeconds = Math.floor(raw / 1_000_000 - WEBKIT_EPOCH_OFFSET_SECONDS);
  return unixSeconds > 0 ? unixSeconds : undefined;
}
