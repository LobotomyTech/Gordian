import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { GordianRuntime, type GordianPage, type TabInfo } from "../src/index.js";

const DEVELOPER_LEAK = /CDP|127\.0\.0\.1|ts_\d|persist:|TaskSpace/;
const SETTINGS_ROUTES = ["profiles", "import", "history", "automation", "approvals"];
const NAVIGATION_SETTLE_MS = 500;

interface PageSettingsState {
  activeProfileId: string;
  profiles: Array<{ id: string; name: string; isActive: boolean; canDelete: boolean }>;
}

describe("gordian:// internal pages", () => {
  let server: http.Server;
  let baseUrl = "";
  let stateDir = "";
  let runtime: GordianRuntime;
  let page: GordianPage;

  before(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "gordian-internal-pages-"));
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>Plain Web Page</title><h1>Hello</h1>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    baseUrl = `http://127.0.0.1:${addr.port}/`;

    runtime = new GordianRuntime({ daemon: { stateDir, headless: true } });
    await runtime.start();
    const task = await runtime.createTask({ name: "internal-pages" });
    const taskPage = task.page("p1");
    assert.ok(taskPage);
    page = taskPage;
  });

  after(async () => {
    await runtime?.close();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true });
  });

  async function settingsCall<T>(expression: string): Promise<T> {
    return page.evaluate<T>(`(async () => { const api = window.gordianSettings; return ${expression}; })()`);
  }

  it("serves the new tab page with a proper title and short omnibox URL", async () => {
    await page.goto("gordian://newtab");
    assert.equal(await page.title(), "New Tab");
    const text = await page.evaluate<string>(() => document.body.innerText);
    assert.doesNotMatch(text, DEVELOPER_LEAK);
    assert.equal(await page.evaluate<boolean>(() => location.search === ""), true);

    const { tabs } = await runtime.daemon.controlRequest<{ tabs: TabInfo[] }>("GET", "/v1/tabs");
    assert.ok(tabs.some((t) => t.url === "gordian://newtab" && t.title === "New Tab"));
  });

  it("rejects settings calls from the new tab origin in the main process", async () => {
    const outcome = await settingsCall<string>("api.getState().then(() => 'allowed', (e) => String(e.message))");
    assert.match(outcome, /not allowed/);
  });

  it("sends new tab searches through the omnibox address handling", async () => {
    const typed = new URL(baseUrl).host;
    await page.evaluate((value: string) => {
      (document.getElementById("search-input") as HTMLInputElement).value = value;
      document.getElementById("search-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    }, typed);
    await page.waitForTimeout(NAVIGATION_SETTLE_MS);
    assert.equal(await page.url(), baseUrl);
    assert.equal(await page.title(), "Plain Web Page");
  });

  it("serves every settings section with title Settings and no developer details", async () => {
    for (const route of SETTINGS_ROUTES) {
      await page.goto(`gordian://settings/${route}`);
      assert.equal(await page.title(), "Settings");
      await page.waitForTimeout(NAVIGATION_SETTLE_MS);
      const text = await page.evaluate<string>(() => document.body.innerText);
      assert.doesNotMatch(text, DEVELOPER_LEAK, `section ${route} leaks developer details`);
    }
    await page.goto("gordian://settings/import");
    const selected = await page.evaluate<string>(() => document.querySelector(".nav-item.selected")?.textContent?.trim() ?? "");
    assert.equal(selected, "Import from Chrome");
    const { tabs } = await runtime.daemon.controlRequest<{ tabs: TabInfo[] }>("GET", "/v1/tabs");
    assert.ok(tabs.some((t) => t.url === "gordian://settings/import" && t.title === "Settings"));
  });

  it("creates, switches and deletes profiles through the settings API", async () => {
    await page.goto("gordian://settings/profiles");
    const created = await settingsCall<{ id: string }>("api.createProfile('QA Lab')");
    assert.equal(created.id, "qa-lab");

    await settingsCall("api.switchProfile('qa-lab')");
    let state = await settingsCall<PageSettingsState>("api.getState()");
    assert.equal(state.activeProfileId, "qa-lab");
    assert.equal(state.profiles.find((p) => p.id === "qa-lab")?.canDelete, false);
    assert.equal(JSON.stringify(state).includes("persist:"), false);

    const activeDelete = await settingsCall<string>("api.deleteProfile('qa-lab').then(() => 'deleted', () => 'refused')");
    assert.equal(activeDelete, "refused");

    await settingsCall("api.switchProfile('default')");
    await settingsCall("api.deleteProfile('qa-lab')");
    state = await settingsCall<PageSettingsState>("api.getState()");
    assert.equal(state.profiles.some((p) => p.id === "qa-lab"), false);
    assert.equal(state.activeProfileId, "default");
  });

  it("hides the settings API from web pages and keeps them out of internal pages", async () => {
    await page.goto(baseUrl);
    assert.equal(await page.evaluate<string>(() => typeof (window as unknown as Record<string, unknown>).gordianSettings), "undefined");

    await page.evaluate(() => {
      window.location.href = "gordian://settings/profiles";
    });
    await page.waitForTimeout(NAVIGATION_SETTLE_MS);
    assert.equal(await page.url(), baseUrl);
    assert.equal(await page.title(), "Plain Web Page");
  });
});
