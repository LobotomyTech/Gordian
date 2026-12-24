import crypto from "node:crypto";
import { cp, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deriveMacOsChromiumKey } from "../src/context/cookie-import.js";

/** Synthetic Chrome user-data dir (Local State + one profile) encrypted with a test Safe Storage secret. */

export const FIXTURE = {
  safeStorageSecret: "fixture-safe-storage-secret",
  profileDirName: "Profile 8",
  displayName: "Siyu",
  cookieValue: "ck-secret-7781",
  domainCookieValue: "dc-secret-4410",
  username: "alice@example.test",
  password: "pw-secret-5523"
} as const;

const WEBKIT_EPOCH_OFFSET_SECONDS = 11_644_473_600n;
const ONE_YEAR_SECONDS = 365n * 24n * 3600n;
const IV = Buffer.alloc(16, 0x20);

function webkitTime(unixSeconds: bigint): bigint {
  return (unixSeconds + WEBKIT_EPOCH_OFFSET_SECONDS) * 1_000_000n;
}

function encryptV10(key: Buffer, plaintext: string, hostKey?: string): Buffer {
  const body = Buffer.from(plaintext, "utf8");
  const payload = hostKey
    ? Buffer.concat([crypto.createHash("sha256").update(hostKey).digest(), body])
    : body;
  const cipher = crypto.createCipheriv("aes-128-cbc", key, IV);
  return Buffer.concat([Buffer.from("v10"), cipher.update(payload), cipher.final()]);
}

/** Chrome derives unpacked extension ids from the manifest key: sha256(SPKI)[0..16] in a–p. */
function extensionIdentity(): { id: string; key: string } {
  const { publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const der = publicKey.export({ type: "spki", format: "der" });
  const hex = crypto.createHash("sha256").update(der).digest("hex").slice(0, 32);
  const id = [...hex].map((c) => String.fromCharCode(97 + Number.parseInt(c, 16))).join("");
  return { id, key: der.toString("base64") };
}

function writeCookies(dbPath: string, key: Buffer): void {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, path TEXT, expires_utc INTEGER,
    is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, encrypted_value BLOB)`);
  const insert = db.prepare("INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const future = webkitTime(now + ONE_YEAR_SECONDS);
  insert.run("127.0.0.1", "gordian_session", "", "/", future, 0, 1, 1, encryptV10(key, FIXTURE.cookieValue, "127.0.0.1"));
  insert.run("127.0.0.1", "session_only", "s1", "/", 0, 0, 0, -1, Buffer.alloc(0));
  insert.run(".example.test", "domain_c", "", "/", future, 1, 0, 0, encryptV10(key, FIXTURE.domainCookieValue));
  insert.run("127.0.0.1", "expired", "old", "/", webkitTime(now - ONE_YEAR_SECONDS), 0, 0, 1, Buffer.alloc(0));
  db.close();
}

function writeLogins(dbPath: string, key: Buffer, origin: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE logins (origin_url TEXT, action_url TEXT, username_element TEXT, username_value TEXT,
    password_element TEXT, password_value BLOB, signon_realm TEXT, blacklisted_by_user INTEGER)`);
  const insert = db.prepare("INSERT INTO logins VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run(`${origin}/login`, `${origin}/session`, "email", FIXTURE.username, "password",
    encryptV10(key, FIXTURE.password), `${origin}/`, 0);
  insert.run("https://never.example/", "", "", "", "", Buffer.alloc(0), "https://never.example/", 1);
  insert.run("android://hash@com.example/", "", "", "bob", "", encryptV10(key, "x"), "android://hash@com.example/", 0);
  db.close();
}

async function writeExtension(profileDir: string): Promise<string> {
  const { id, key } = extensionIdentity();
  const dir = path.join(profileDir, "Extensions", id, "1.0.0_0");
  await mkdir(path.join(dir, "_metadata"), { recursive: true });
  const manifest = {
    manifest_version: 3,
    name: "Gordian Fixture Extension",
    version: "1.0.0",
    key,
    content_scripts: [{ matches: ["http://127.0.0.1/*"], js: ["cs.js"], run_at: "document_end" }]
  };
  await writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest));
  await writeFile(path.join(dir, "cs.js"), 'document.documentElement.dataset.gordianExt = "loaded";');
  await writeFile(path.join(dir, "_metadata", "verified_contents.json"), "[]");
  return id;
}

const BOOKMARKS = {
  roots: {
    bookmark_bar: {
      type: "folder",
      children: [
        { type: "url", url: "https://a.example/" },
        { type: "folder", children: [{ type: "url", url: "https://b.example/" }] }
      ]
    },
    other: { type: "folder", children: [{ type: "url", url: "https://c.example/" }] }
  },
  version: 1
};

/**
 * @param origin page origin the saved login belongs to (e.g. http://127.0.0.1:1234)
 * @param storageFrom optional dir whose `Local Storage`/`IndexedDB` become the profile's site data
 */
export async function createChromeFixture(
  root: string,
  origin: string,
  storageFrom?: string
): Promise<{ profileDir: string; extensionId: string }> {
  const key = deriveMacOsChromiumKey(FIXTURE.safeStorageSecret);
  const profileDir = path.join(root, FIXTURE.profileDirName);
  await mkdir(path.join(profileDir, "Network"), { recursive: true });
  await mkdir(path.join(root, "System Profile"), { recursive: true });
  await writeFile(
    path.join(root, "Local State"),
    JSON.stringify({ profile: { info_cache: { [FIXTURE.profileDirName]: { name: FIXTURE.displayName } } } })
  );
  const history = new DatabaseSync(path.join(profileDir, "History"));
  try {
    history.exec(`
      CREATE TABLE urls(id INTEGER PRIMARY KEY, url TEXT, title TEXT, last_visit_time INTEGER);
      CREATE TABLE visits(url INTEGER, visit_time INTEGER);
      INSERT INTO urls VALUES (1, 'https://example.test/archive', 'Archive', 13344473600000000),
                              (2, 'javascript:alert(1)', 'Unsafe', 13344473600000000),
                              (3, 'https://news.example/', 'News', 13344473600000001);
      INSERT INTO visits VALUES (1, 13344473600000000), (1, 13344473599000000);
    `);
  } finally {
    history.close();
  }
  writeCookies(path.join(profileDir, "Network", "Cookies"), key);
  writeLogins(path.join(profileDir, "Login Data"), key, origin);
  await writeFile(path.join(profileDir, "Bookmarks"), JSON.stringify(BOOKMARKS));
  await writeFile(
    path.join(profileDir, "Preferences"),
    JSON.stringify({ intl: { accept_languages: "fr-FR,fr" }, homepage: "https://home.example/", session: {} })
  );
  const extensionId = await writeExtension(profileDir);
  if (storageFrom) {
    for (const dir of ["Local Storage", "IndexedDB"]) {
      await cp(path.join(storageFrom, dir), path.join(profileDir, dir), { recursive: true });
    }
  }
  return { profileDir, extensionId };
}
