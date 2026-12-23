import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { safeStorage } from "electron";
import type { ChromeSavedLogin } from "../context/chrome-source.js";

/**
 * Per-profile saved logins. Passwords are re-encrypted with Gordian's own OS-backed key
 * (`safeStorage`) the moment they are read from Chrome and are only decrypted to fill a form.
 */

export interface SavedLoginRecord {
  origin: string;
  signonRealm: string;
  actionUrl: string;
  username: string;
  usernameElement: string;
  passwordElement: string;
  /** base64 of `safeStorage.encryptStringAsync(password)`. */
  encryptedPassword: string;
  importedAt: string;
}

interface SavedLoginsFile {
  version: 1;
  logins: SavedLoginRecord[];
}

const SAVED_LOGINS_FILE = "saved-logins.json";
const OWNER_ONLY_MODE = 0o600;
/** Separate JS world so page scripts cannot observe or patch the code that sets the fields. */
export const LOGIN_FILL_WORLD_ID = 1_001;

export async function readSavedLogins(profileDir: string): Promise<SavedLoginRecord[]> {
  const filePath = path.join(profileDir, SAVED_LOGINS_FILE);
  if (!existsSync(filePath)) {
    return [];
  }
  const parsed = JSON.parse(await readFile(filePath, "utf8")) as SavedLoginsFile;
  return Array.isArray(parsed.logins) ? parsed.logins : [];
}

/** Encrypts and merges logins (same origin + username replaces). Returns how many were stored. */
export async function storeSavedLogins(
  profileDir: string,
  logins: readonly ChromeSavedLogin[]
): Promise<number> {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    throw new Error("Secure storage is not available on this system, so passwords were not imported.");
  }
  const importedAt = new Date().toISOString();
  const byKey = new Map<string, SavedLoginRecord>();
  for (const existing of await readSavedLogins(profileDir)) {
    byKey.set(`${existing.origin}\n${existing.username}`, existing);
  }
  for (const login of logins) {
    const encrypted = await safeStorage.encryptStringAsync(login.password);
    byKey.set(`${login.origin}\n${login.username}`, {
      origin: login.origin,
      signonRealm: login.signonRealm,
      actionUrl: login.actionUrl,
      username: login.username,
      usernameElement: login.usernameElement,
      passwordElement: login.passwordElement,
      encryptedPassword: encrypted.toString("base64"),
      importedAt
    });
  }
  await mkdir(profileDir, { recursive: true });
  const filePath = path.join(profileDir, SAVED_LOGINS_FILE);
  const tmpPath = `${filePath}.tmp`;
  const payload: SavedLoginsFile = { version: 1, logins: [...byKey.values()] };
  await writeFile(tmpPath, JSON.stringify(payload, null, 2), { mode: OWNER_ONLY_MODE });
  await rename(tmpPath, filePath);
  return logins.length;
}

export function pickSavedLogin(
  records: readonly SavedLoginRecord[],
  pageOrigin: string,
  username?: string
): SavedLoginRecord | undefined {
  const matching = records.filter(
    (r) => r.origin === pageOrigin || r.signonRealm === `${pageOrigin}/`
  );
  return username === undefined ? matching[0] : matching.find((r) => r.username === username);
}

export async function decryptSavedPassword(record: SavedLoginRecord): Promise<string> {
  const { result } = await safeStorage.decryptStringAsync(
    Buffer.from(record.encryptedPassword, "base64")
  );
  return result;
}

/**
 * Builds the isolated-world script that fills the form. The page origin is re-checked inside
 * the page so a navigation between lookup and execution can never receive the credential.
 */
export function buildLoginFillScript(args: {
  origin: string;
  username: string;
  password: string;
  usernameElement: string;
  passwordElement: string;
}): string {
  return `(() => {
  const a = ${JSON.stringify(args)};
  if (location.origin !== a.origin) return false;
  const usable = (el) => !el.disabled && !el.readOnly && el.getClientRects().length > 0;
  const inputs = [...document.querySelectorAll("input")].filter(usable);
  const named = (n) => (n ? inputs.find((el) => el.name === n || el.id === n) : undefined);
  const pw = named(a.passwordElement) ?? inputs.find((el) => el.type === "password");
  if (!pw) return false;
  const textLike = (el) => ["text", "email", "tel"].includes(el.type);
  const user = named(a.usernameElement) ?? inputs
    .filter((el) => textLike(el) && (!pw.form || el.form === pw.form))
    .filter((el) => el.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING)
    .pop();
  const set = (el, value) => {
    el.focus();
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  if (user && a.username) set(user, a.username);
  set(pw, a.password);
  return true;
})()`;
}
