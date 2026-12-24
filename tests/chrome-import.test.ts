import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  SourceAccessDeniedError,
  countBookmarkUrls,
  listChromeSourceProfiles,
  readChromeLogins,
  readChromeSettings,
  readSafeStorageKey,
  toElectronCookie
} from "../src/context/chrome-source.js";
import { deriveMacOsChromiumKey, readCookiesDatabase } from "../src/context/cookie-import.js";
import type { Session } from "electron";
import { importCookies } from "../src/electron/import-cookies.js";
import { FIXTURE, createChromeFixture } from "./chrome-import-fixture.js";

const ORIGIN = "http://127.0.0.1:4321";

describe("Chrome import source reading", () => {
  let root = "";
  let profileDir = "";
  const key = deriveMacOsChromiumKey(FIXTURE.safeStorageSecret);

  before(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "gordian-chrome-src-"));
    ({ profileDir } = await createChromeFixture(root, ORIGIN));
  });

  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("lists profiles with Local State display names and ignores non-profile dirs", async () => {
    const sources = await listChromeSourceProfiles([
      { browser: "chrome", root, keychain: [] },
      { browser: "edge", root: path.join(root, "missing"), keychain: [] }
    ]);
    assert.deepEqual(sources, [
      { dir: profileDir, directoryName: "Profile 8", displayName: "Siyu", browser: "chrome" }
    ]);
  });

  it("reports a permission problem instead of an empty list when browser data is unreadable", async () => {
    const locked = path.join(root, "Locked");
    await mkdir(locked);
    await chmod(locked, 0o000);
    try {
      const lockedRoot = { browser: "brave" as const, root: locked, keychain: [] };
      await assert.rejects(listChromeSourceProfiles([lockedRoot]), SourceAccessDeniedError);
      const mixed = await listChromeSourceProfiles([lockedRoot, { browser: "chrome", root, keychain: [] }]);
      assert.equal(mixed.length, 1);
    } finally {
      await chmod(locked, 0o700);
    }
  });

  it("decrypts saved passwords, skipping never-save and non-web entries", async () => {
    const { logins, skipped } = await readChromeLogins(profileDir, key);
    assert.equal(skipped, 1);
    assert.equal(logins.length, 1);
    assert.deepEqual(
      { ...logins[0], password: logins[0]?.password === FIXTURE.password },
      {
        origin: ORIGIN,
        signonRealm: `${ORIGIN}/`,
        actionUrl: `${ORIGIN}/session`,
        username: FIXTURE.username,
        usernameElement: "email",
        passwordElement: "password",
        password: true
      }
    );
  });

  it("maps cookies to Electron: host-only vs domain, session vs persistent, expired dropped", async () => {
    const { cookies, stats } = await readCookiesDatabase(path.join(profileDir, "Network", "Cookies"), key);
    assert.equal(stats.decryptedCount, 4);
    const now = Date.now() / 1000;
    const byName = new Map(cookies.map((c) => [c.name, toElectronCookie(c, now)]));

    const hostOnly = byName.get("gordian_session");
    assert.equal(hostOnly?.url, "http://127.0.0.1/");
    assert.equal(hostOnly?.domain, undefined);
    assert.equal(hostOnly?.value, FIXTURE.cookieValue);
    assert.equal(hostOnly?.httpOnly, true);
    assert.equal(hostOnly?.sameSite, "lax");
    assert.ok((hostOnly?.expirationDate ?? 0) > now);

    const session = byName.get("session_only");
    assert.equal(session?.expirationDate, undefined);
    assert.equal(session?.sameSite, "unspecified");

    const domain = byName.get("domain_c");
    assert.equal(domain?.url, "https://example.test/");
    assert.equal(domain?.domain, ".example.test");
    assert.equal(domain?.secure, true);
    assert.equal(domain?.sameSite, "no_restriction");

    assert.equal(byName.get("expired"), undefined);
  });

  it("only counts cookies read back and never returns rejection details", async () => {
    const warnings: string[] = [];
    const session = {
      cookies: {
        async set(details: { name: string; value: string }) {
          if (details.name === "gordian_session") throw new Error(details.value);
        },
        async flushStore() { return; },
        async get() { return []; }
      }
    } as unknown as Session;
    const result = await importCookies(profileDir, key, session, warnings);
    assert.deepEqual(result, { imported: 0, domains: 0, skipped: 4 });
    assert.equal(warnings.some((warning) => warning.includes(FIXTURE.cookieValue)), false);
    assert.ok(warnings.some((warning) => warning.includes("3 cookies")));
  });

  it("counts bookmarks and separates applicable from non-applicable settings", async () => {
    const bookmarks = JSON.parse(await readFile(path.join(profileDir, "Bookmarks"), "utf8")) as unknown;
    assert.equal(countBookmarkUrls(bookmarks), 3);
    assert.equal(countBookmarkUrls(null), 0);
    const settings = await readChromeSettings(profileDir);
    assert.equal(settings.acceptLanguages, "fr-FR,fr");
    assert.deepEqual(settings.notImported, ["Home page", "Startup pages"]);
  });

  it("uses the explicit Safe Storage secret instead of the Keychain when provided", async () => {
    const previous = process.env.GORDIAN_SAFE_STORAGE_PASSWORD;
    process.env.GORDIAN_SAFE_STORAGE_PASSWORD = FIXTURE.safeStorageSecret;
    try {
      assert.deepEqual(await readSafeStorageKey(profileDir, []), key);
    } finally {
      if (previous === undefined) {
        delete process.env.GORDIAN_SAFE_STORAGE_PASSWORD;
      } else {
        process.env.GORDIAN_SAFE_STORAGE_PASSWORD = previous;
      }
    }
  });
});
