import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { GordianRuntime, type TaskSession } from "../src/index.js";
import type { ImportReport, SavedLoginSummary } from "../src/electron/contracts.js";
import { FIXTURE, createChromeFixture } from "./chrome-import-fixture.js";

const SECRETS = [FIXTURE.cookieValue, FIXTURE.domainCookieValue, FIXTURE.password, FIXTURE.safeStorageSecret];
const POLL_INTERVAL_MS = 150;
const POLL_ATTEMPTS = 40;
const TARGET_PROFILE = "siyu-chrome";

const PAGES: Record<string, string> = {
  "/seed": `<script>
    localStorage.setItem("gordian_ls", "ls-from-chrome");
    const open = indexedDB.open("gordian", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("kv");
    open.onsuccess = () => {
      const tx = open.result.transaction("kv", "readwrite");
      tx.objectStore("kv").put("idb-from-chrome", "k");
      tx.oncomplete = () => { open.result.close(); document.title = "seeded"; };
    };
  </script>`,
  "/check": `<div id="ls"></div><div id="idb"></div><script>
    document.getElementById("ls").textContent = localStorage.getItem("gordian_ls") || "";
    const open = indexedDB.open("gordian", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("kv");
    open.onsuccess = () => {
      const req = open.result.transaction("kv").objectStore("kv").get("k");
      req.onsuccess = () => { document.getElementById("idb").textContent = req.result || "none"; };
    };
  </script>`,
  "/login": `<form><input id="email" name="email" type="email"><input id="pw" name="password" type="password"></form>`
};

interface CheckResult {
  cookie: string;
  ls: string;
  idb: string;
  ext: string;
}

async function poll<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (let i = 0; i < POLL_ATTEMPTS && !done(value); i += 1) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    value = await read();
  }
  return value;
}

function assertNoSecrets(label: string, payload: unknown): void {
  const text = JSON.stringify(payload);
  for (const secret of SECRETS) {
    assert.equal(text.includes(secret), false, `${label} must not contain secret values`);
  }
}

describe("Import from Chrome into an isolated Electron profile", () => {
  let server: http.Server;
  let baseUrl = "";
  let stateDir = "";
  let chromeRoot = "";
  let runtime: GordianRuntime;
  let extensionId = "";

  const startRuntime = async (): Promise<void> => {
    runtime = new GordianRuntime({ daemon: { stateDir, headless: true } });
    await runtime.start();
  };

  const control = <T>(method: "GET" | "POST" | "DELETE", route: string, body?: unknown): Promise<T> =>
    runtime.daemon.controlRequest<T>(method, route, body);

  const checkProfile = async (profileId: string, name: string): Promise<CheckResult> => {
    const task: TaskSession = await runtime.createTask({ name, profileId });
    const page = task.page("p1");
    assert.ok(page);
    await page.goto(`${baseUrl}/check`);
    const result = await poll(
      () =>
        page.evaluate(() => ({
          cookie: document.getElementById("hdr")?.textContent ?? "",
          ls: document.getElementById("ls")?.textContent ?? "",
          idb: document.getElementById("idb")?.textContent ?? "",
          ext: document.documentElement.dataset.gordianExt ?? ""
        })),
      (r) => r.idb !== ""
    );
    await task.finish();
    return result;
  };

  before(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "gordian-import-e2e-"));
    chromeRoot = await mkdtemp(path.join(os.tmpdir(), "gordian-import-chrome-"));
    process.env.GORDIAN_SAFE_STORAGE_PASSWORD = FIXTURE.safeStorageSecret;
    server = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      // Echo the request's Cookie header so HttpOnly cookies are observable too.
      const echo = `<div id="hdr">${req.headers.cookie ?? ""}</div>`;
      res.end(`<!doctype html><html><head><title>${pathname}</title></head><body>${echo}${PAGES[pathname] ?? ""}</body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    baseUrl = `http://127.0.0.1:${addr.port}`;

    // Produce real Chromium site data (Local Storage + IndexedDB) for the fixture's origin.
    await startRuntime();
    const seed = await runtime.createTask({ name: "seed", profileId: "seed" });
    const seedPage = seed.page("p1");
    assert.ok(seedPage);
    await seedPage.goto(`${baseUrl}/seed`);
    assert.equal(await poll(() => seedPage.title(), (t) => t === "seeded"), "seeded");
    await seed.finish();
    await runtime.close();

    const seedPartition = path.join(stateDir, "electron-data", "Partitions", "seed");
    ({ extensionId } = await createChromeFixture(chromeRoot, baseUrl, seedPartition));
    await writeFile(path.join(chromeRoot, FIXTURE.profileDirName, "AccountBookmarks"), JSON.stringify({
      roots: { bookmark_bar: { type: "folder", children: [{ type: "url", name: "Account sample", url: baseUrl + "/check" }] } }
    }));
    await startRuntime();
  });

  after(async () => {
    await runtime?.close().catch((err: unknown) => console.warn("runtime close failed", err));
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    delete process.env.GORDIAN_SAFE_STORAGE_PASSWORD;
    await rm(stateDir, { recursive: true, force: true });
    await rm(chromeRoot, { recursive: true, force: true });
  });

  it("imports every item into a new profile and reports counts only", async () => {
    const report = await control<ImportReport>("POST", "/v1/import", {
      sourceDir: path.join(chromeRoot, FIXTURE.profileDirName),
      newProfileName: "Siyu Chrome",
      items: ["cookies", "extensions", "passwords", "bookmarks", "history"]
    });
    assertNoSecrets("import report", report);
    assert.equal(report.targetProfileId, TARGET_PROFILE);
    assert.deepEqual(report.cookies, { imported: 3, skipped: 1, domains: 2 });
    assert.deepEqual(report.storage, { copied: true });
    assert.deepEqual(report.extensions, {
      loaded: [{ id: extensionId, name: "Gordian Fixture Extension" }],
      skipped: []
    });
    assert.deepEqual(report.passwords, { imported: 1, skipped: 1 });
    assert.deepEqual(report.history, { imported: 3 });
    assert.deepEqual(report.bookmarks, { imported: 4 });
    assert.deepEqual(report.settings, { imported: ["Preferred languages"], notImported: ["Home page", "Startup pages"] });
    assert.deepEqual(report.warnings, []);

    const savedFile = path.join(stateDir, "profiles", TARGET_PROFILE, "saved-logins.json");
    assertNoSecrets("saved-logins.json", await readFile(savedFile, "utf8"));
    assert.equal((await stat(savedFile)).mode & 0o777, 0o600);
  });

  it("makes cookies, localStorage, IndexedDB and the extension visible only in the target profile", async () => {
    const imported = await checkProfile(TARGET_PROFILE, "imported-check");
    assert.ok(imported.cookie.includes(`gordian_session=${FIXTURE.cookieValue}`));
    assert.ok(imported.cookie.includes("session_only=s1"));
    assert.equal(imported.ls, "ls-from-chrome");
    assert.equal(imported.idb, "idb-from-chrome");
    assert.equal(imported.ext, "loaded");

    const other = await checkProfile("default", "default-check");
    assert.equal(other.cookie, "");
    assert.equal(other.ls, "");
    assert.equal(other.idb, "none");
    assert.equal(other.ext, "");

    const { extensions } = await control<{ extensions: Array<{ id: string }> }>(
      "GET",
      `/v1/profiles/${TARGET_PROFILE}/extensions`
    );
    assert.deepEqual(extensions.map((e) => e.id), [extensionId]);
  });

  it("does not duplicate visits or merge a new import into a profile with the same name", async () => {
    const sourceDir = path.join(chromeRoot, FIXTURE.profileDirName);
    const repeat = await control<ImportReport>("POST", "/v1/import", {
      sourceDir, targetProfileId: TARGET_PROFILE, items: ["history"]
    });
    assert.equal(repeat.history?.imported, 0);
    const collision = await control<ImportReport>("POST", "/v1/import", {
      sourceDir, newProfileName: "Default", items: ["history"]
    });
    assert.notEqual(collision.targetProfileId, "default");
    assert.equal(collision.history?.imported, 3);
  });

  it("reports unreadable bookmarks without leaking input or replacing the previous import", async () => {
    const sourceDir = await mkdtemp(path.join(chromeRoot, "broken-"));
    const sentinel = "malformed-private-input";
    await writeFile(path.join(sourceDir, "AccountBookmarks"), sentinel);
    await writeFile(path.join(sourceDir, "Preferences"), sentinel);
    const report = await control<ImportReport>("POST", "/v1/import", {
      sourceDir, targetProfileId: TARGET_PROFILE, items: ["bookmarks"]
    });
    assert.equal(report.bookmarks, undefined);
    assert.equal(report.warnings.length, 2);
    assert.equal(JSON.stringify(report).includes(sentinel), false);
    assert.equal((await readFile(path.join(stateDir, "electron.log"), "utf8")).includes(sentinel), false);
  });

  it("lists saved logins without secrets and fills the sign-in form", async () => {
    const { logins } = await control<{ logins: SavedLoginSummary[] }>("GET", `/v1/profiles/${TARGET_PROFILE}/logins`);
    assert.deepEqual(logins, [{ origin: baseUrl, username: FIXTURE.username }]);
    const filtered = await control<{ logins: SavedLoginSummary[] }>(
      "GET",
      `/v1/profiles/${TARGET_PROFILE}/logins?origin=${encodeURIComponent("https://other.example")}`
    );
    assert.deepEqual(filtered.logins, []);

    const task = await runtime.createTask({ name: "login", profileId: TARGET_PROFILE });
    const page = task.page("p1");
    const tabId = task.getTabId("p1");
    assert.ok(page && tabId);
    await page.goto(`${baseUrl}/login`);
    const fill = await control<{ filled: boolean; username?: string }>("POST", `/v1/tabs/${tabId}/fill-login`, {});
    assertNoSecrets("fill-login response", fill);
    assert.deepEqual(fill, { filled: true, username: FIXTURE.username });
    const values = await page.evaluate(() => ({
      email: (document.getElementById("email") as HTMLInputElement).value,
      pw: (document.getElementById("pw") as HTMLInputElement).value
    }));
    assert.deepEqual(values, { email: FIXTURE.username, pw: FIXTURE.password });
    await task.finish();
  });

  it("does not overwrite site data of a profile that is already open", async () => {
    const report = await control<ImportReport>("POST", "/v1/import", {
      sourceDir: path.join(chromeRoot, FIXTURE.profileDirName),
      targetProfileId: TARGET_PROFILE,
      items: ["cookies"]
    });
    assert.equal(report.storage?.copied, false);
    assert.ok(report.storage?.reason);
    await assert.rejects(control("POST", "/v1/import", { sourceDir: chromeRoot, items: [] }), /at least one item/);
  });

  it("keeps imported state across a restart; session cookies end with the session", async () => {
    await runtime.close();
    await startRuntime();
    const restarted = await checkProfile(TARGET_PROFILE, "restart-check");
    assert.ok(restarted.cookie.includes(`gordian_session=${FIXTURE.cookieValue}`));
    assert.equal(restarted.cookie.includes("session_only"), false);
    assert.equal(restarted.ls, "ls-from-chrome");
    assert.equal(restarted.idb, "idb-from-chrome");
    assert.equal(restarted.ext, "loaded");

    const log = await readFile(path.join(stateDir, "electron.log"), "utf8");
    assertNoSecrets("electron.log", log);
  });

  it("shows and searches imported bookmarks only in the owning session after restart", async () => {
    for (const [profileId, isolated, expected] of [
      [TARGET_PROFILE, false, 4], ["default", false, 0], [TARGET_PROFILE, true, 0]
    ] as const) {
      const task = await runtime.createTask({ name: "bookmark-check", profileId, isolated });
      const page = task.page("p1")!;
      await page.goto("gordian://settings/bookmarks");
      const count = () => page.evaluate(() => document.querySelector("#chrome-bookmarks")?.childElementCount
        ? document.querySelectorAll("#chrome-bookmarks .item").length : -1);
      assert.equal(await poll(count, (n) => n >= 0), expected);
      if (expected) {
        await page.evaluate(() => {
          const query = document.querySelector<HTMLInputElement>("#bookmarks-query")!;
          query.value = "account sample";
          query.dispatchEvent(new Event("input"));
        });
        assert.equal(await poll(count, (n) => n === 1), 1);
        await page.evaluate(() => document.querySelector<HTMLButtonElement>("#chrome-bookmarks button")!.click());
        assert.equal(await poll(() => page.title(), (title) => title === "/check"), "/check");
      }
      await task.finish();
    }
  });

  it("shows imported visits after restart only in the owning session", async () => {
    for (const [profileId, isolated, expected] of [
      [TARGET_PROFILE, false, 3], ["default", false, 0], [TARGET_PROFILE, true, 0]
    ] as const) {
      const task = await runtime.createTask({ name: "history-check", profileId, isolated });
      const page = task.page("p1")!;
      await page.goto("gordian://settings/history");
      const count = await poll(() => page.evaluate(() =>
        document.querySelector("#chrome-visits")?.childElementCount ?
          document.querySelectorAll("#chrome-visits .item").length : -1
      ), (value) => value !== -1);
      assert.equal(count, expected);
      if (expected) {
        await page.evaluate(() => {
          const query = document.querySelector<HTMLInputElement>("#history-query")!;
          query.value = "archive";
          query.dispatchEvent(new Event("input"));
        });
        assert.equal(await poll(() => page.evaluate(() =>
          document.querySelectorAll("#chrome-visits .item").length
        ), (value) => value === 2), 2);
      }
      await task.finish();
    }
  });
});
