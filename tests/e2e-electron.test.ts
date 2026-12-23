import { execFile } from "node:child_process";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  GordianDaemon,
  GordianRuntime,
  type BrowserStateSnapshot,
  type TabInfo,
  type TaskSpaceInfo
} from "../src/index.js";
import { runCli } from "../src/cli.js";

const execFileAsync = promisify(execFile);

async function listGordianGoogleChromeProcesses(stateDir: string): Promise<string[]> {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.includes("Google Chrome") && line.includes(stateDir));
}

describe("Electron built-in Chromium desktop browser E2E", () => {
  let server: http.Server;
  let baseUrl = "";
  let stateDir = "";
  let runtime: GordianRuntime;

  before(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "gordian-electron-e2e-"));

    server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");

      if (reqUrl.pathname === "/page2") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html><head><title>Second Page</title></head>
          <body>
            <h1>Gordian Page Two</h1>
            <a id="back-link" href="/">Back Home</a>
          </body></html>`);
        return;
      }

      if (reqUrl.pathname === "/auth-set") {
        const token = reqUrl.searchParams.get("token") ?? "empty";
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": `gordian_session=${encodeURIComponent(token)}; Path=/; Max-Age=3600`
        });
        res.end(`<!doctype html>
          <html><head><title>Auth Set</title></head>
          <body>
            <div id="token-val">${token}</div>
            <script>localStorage.setItem("gordian_user", ${JSON.stringify(token)});</script>
          </body></html>`);
        return;
      }

      if (reqUrl.pathname === "/auth-check") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html><head><title>Auth Check</title></head>
          <body>
            <div id="cookie-echo">${req.headers.cookie ?? ""}</div>
            <div id="ls-echo"></div>
            <script>
              document.getElementById("ls-echo").textContent = localStorage.getItem("gordian_user") || "";
            </script>
          </body></html>`);
        return;
      }

      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html>
          <head><title>Gordian Electron Test Surface</title></head>
          <body>
            <h1>Gordian Built-in Chromium</h1>
            <form onsubmit="event.preventDefault(); document.getElementById('status').textContent = document.getElementById('query').value;">
              <label for="query">Search Input</label>
              <input id="query" type="text" placeholder="Type here" />
              <button id="go-btn" type="submit">Apply</button>
            </form>
            <div id="status">idle</div>
            <a id="page2-link" href="/page2">Go Page 2</a>
          </body>
        </html>`);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    baseUrl = `http://127.0.0.1:${addr.port}`;

    runtime = new GordianRuntime({
      daemon: {
        stateDir,
        headless: true
      }
    });
    await runtime.start();
  });

  after(async () => {
    await runtime?.close().catch(() => undefined);
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it("boots built-in Electron Chromium without ever spawning external Google Chrome", async () => {
    const state = await runtime.daemon.controlRequest<BrowserStateSnapshot>("GET", "/v1/state");
    assert.ok(state.chromiumVersion.length > 0);
    assert.ok(state.electronVersion.length > 0);
    assert.equal(state.activeProfileId, "default");
    assert.ok(state.visibleTabs.length >= 1);

    const strayChrome = await listGordianGoogleChromeProcesses(stateDir);
    assert.equal(strayChrome.length, 0, "No external Google Chrome process may be spawned");
  });

  it("supports multi-tab browsing, navigation, and tab switching inside Electron", async () => {
    const { tab: tabA } = await runtime.daemon.controlRequest<{ tab: TabInfo }>("POST", "/v1/tabs", {
      url: baseUrl,
      activate: true
    });
    const { tab: tabB } = await runtime.daemon.controlRequest<{ tab: TabInfo }>("POST", "/v1/tabs", {
      url: `${baseUrl}/page2`,
      activate: true
    });

    assert.ok(tabA.targetId.length > 0);
    assert.ok(tabB.targetId.length > 0);
    assert.notEqual(tabA.tabId, tabB.tabId);

    const switched = await runtime.daemon.controlRequest<BrowserStateSnapshot>(
      "POST",
      `/v1/tabs/${encodeURIComponent(tabA.tabId)}/activate`
    );
    assert.equal(switched.activeTabId, tabA.tabId);

    await runtime.daemon.controlRequest("DELETE", `/v1/tabs/${encodeURIComponent(tabB.tabId)}`);
    await runtime.daemon.controlRequest("DELETE", `/v1/tabs/${encodeURIComponent(tabA.tabId)}`);
  });

  it("isolates TaskSpaces and drives tabs end-to-end via CLI + CDP", async () => {
    const screenshotPath = path.join(stateDir, "cli-shot.png");

    const openCode = await runCli([
      "open",
      baseUrl,
      "--task",
      "cli-smoke",
      "--state-dir",
      stateDir
    ]);
    assert.equal(openCode, 0);

    const fillCode = await runCli([
      "fill",
      "loc=css:#query",
      "electron-ok",
      "--task",
      "cli-smoke",
      "--state-dir",
      stateDir
    ]);
    assert.equal(fillCode, 0);

    const clickCode = await runCli([
      "click",
      "loc=css:#go-btn",
      "--task",
      "cli-smoke",
      "--state-dir",
      stateDir
    ]);
    assert.equal(clickCode, 0);

    const { taskSpaces } = await runtime.daemon.controlRequest<{
      taskSpaces: TaskSpaceInfo[];
    }>("GET", "/v1/taskspaces");
    const space = taskSpaces.find((s) => s.name === "cli-smoke");
    assert.ok(space, "TaskSpace cli-smoke should appear live in Gordian.app");
    assert.equal(space.partition, "persist:default");

    const shotCode = await runCli([
      "screenshot",
      screenshotPath,
      "--task",
      "cli-smoke",
      "--state-dir",
      stateDir
    ]);
    assert.equal(shotCode, 0);
    assert.ok(existsSync(screenshotPath));
    const shotStat = await stat(screenshotPath);
    assert.ok(shotStat.size > 1000);

    const closeCode = await runCli(["task", "close", "cli-smoke", "--state-dir", stateDir]);
    assert.equal(closeCode, 0);
  });

  it("isolates persist:<profile> cookies/localStorage and persists them across restarts", async () => {
    // Create profile "work" and store session cookie + localStorage in persist:work
    await runtime.daemon.controlRequest("POST", "/v1/profiles", {
      name: "work",
      switch: true
    });

    const workTask = await runtime.createTask({ name: "work-auth", profileId: "work" });
    const workPage = workTask.page("p1");
    assert.ok(workPage);
    await workPage.goto(`${baseUrl}/auth-set?token=work-secret-42`);
    await workTask.finish();

    // Verify default profile does NOT see work profile's cookie or localStorage
    const defaultTask = await runtime.createTask({ name: "default-check", profileId: "default" });
    const defaultPage = defaultTask.page("p1");
    assert.ok(defaultPage);
    await defaultPage.goto(`${baseUrl}/auth-check`);
    const defaultResult = await defaultPage.evaluate(() => ({
      cookie: document.getElementById("cookie-echo")?.textContent ?? "",
      ls: document.getElementById("ls-echo")?.textContent ?? ""
    }));
    assert.equal(defaultResult.cookie.includes("work-secret-42"), false);
    assert.equal(defaultResult.ls, "");
    await defaultTask.finish();

    // Restart the entire Electron browser on the same stateDir and verify persistence
    await runtime.close();

    const restartedDaemon = new GordianDaemon({ stateDir, headless: true });
    runtime = new GordianRuntime({ daemon: restartedDaemon });
    await runtime.start();

    const verifyTask = await runtime.createTask({ name: "work-verify", profileId: "work" });
    const verifyPage = verifyTask.page("p1");
    assert.ok(verifyPage);
    await verifyPage.goto(`${baseUrl}/auth-check`);
    const persisted = await verifyPage.evaluate(() => ({
      cookie: document.getElementById("cookie-echo")?.textContent ?? "",
      ls: document.getElementById("ls-echo")?.textContent ?? ""
    }));
    assert.ok(persisted.cookie.includes("gordian_session=work-secret-42"));
    assert.equal(persisted.ls, "work-secret-42");
    await verifyTask.finish();
  });

  it("keeps WebRTC off LAN interfaces so macOS never raises the Local Network prompt", async () => {
    const task = await runtime.createTask({ name: "webrtc-lan-guard", profileId: "default" });
    const page = task.page("p1");
    assert.ok(page);
    await page.goto(baseUrl);

    const gatherTimeoutMs = 3_000;
    const candidates = await page.evaluate(async (timeoutMs: number) => {
      const pc = new RTCPeerConnection();
      const found: string[] = [];
      pc.addEventListener("icecandidate", (event) => {
        if (event.candidate?.candidate) {
          found.push(event.candidate.candidate);
        }
      });
      pc.createDataChannel("probe");
      await pc.setLocalDescription(await pc.createOffer());
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        pc.addEventListener("icegatheringstatechange", () => {
          if (pc.iceGatheringState === "complete") {
            clearTimeout(timer);
            resolve();
          }
        });
      });
      pc.close();
      return found;
    }, gatherTimeoutMs);

    const hostCandidates = candidates.filter((candidate) => / typ host/.test(candidate));
    assert.deepEqual(
      hostCandidates,
      [],
      "WebRTC must not bind LAN/link-local interfaces or publish mDNS host candidates"
    );
    await task.finish();
  });
});
