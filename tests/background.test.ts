import { execFile } from "node:child_process";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { GordianDaemon, GordianRuntime } from "../src/index.js";
import { runCli } from "../src/cli.js";

const execFileAsync = promisify(execFile);
/** Every agent step must finish well inside this, hidden or not; a stalled compositor would blow it. */
const STEP_BUDGET_MS = 10_000;
const TIMER_DELAY_MS = 250;
const APP_EXIT_TIMEOUT_MS = 10_000;
const CLOSE_SETTLE_MS = 300;

const FIXTURE_HTML = `<!doctype html><html><head><title>Background Fixture</title></head><body>
  <input id="name" type="text" />
  <button id="go">Go</button>
  <div id="status">idle</div>
  <script>
    document.getElementById("go").addEventListener("click", () => {
      // Timer followed by rAF: both stall in a throttled/background renderer.
      setTimeout(() => requestAnimationFrame(() => {
        document.getElementById("status").textContent = "done:" + document.getElementById("name").value;
      }), ${TIMER_DELAY_MS});
    });
  </script></body></html>`;

async function withinBudget<T>(label: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} exceeded ${STEP_BUDGET_MS}ms`)), STEP_BUDGET_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Frontmost app via LaunchServices; unlike System Events this needs no Automation permission. */
async function frontmostApp(): Promise<{ asn: string; name: string } | undefined> {
  if (process.platform !== "darwin") {
    return undefined;
  }
  try {
    const { stdout: asnOut } = await execFileAsync("lsappinfo", ["front"]);
    const asn = asnOut.trim();
    const { stdout: info } = await execFileAsync("lsappinfo", ["info", asn]);
    return { asn, name: info.match(/^"([^"]*)"/)?.[1] ?? "unknown" };
  } catch (err) {
    console.error("[background.test] frontmost app probe unavailable:", err);
    return undefined;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("Background operation (visible app, never focused)", () => {
  let server: http.Server;
  let baseUrl = "";
  let stateDir = "";
  let runtime: GordianRuntime;

  before(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "gordian-background-e2e-"));
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(FIXTURE_HTML);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await runtime?.close().catch((err: unknown) => console.error("[background.test] runtime close:", err));
    const leftover = new GordianDaemon({ stateDir });
    if (await leftover.tryAttachExisting()) {
      await leftover.stop();
    }
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true });
  });

  it("launches from the CLI without changing the frontmost app", async () => {
    const before = await frontmostApp();
    const code = await runCli(["open", baseUrl, "--task", "cli-bg", "--state-dir", stateDir]);
    assert.equal(code, 0);
    const afterOpen = await frontmostApp();
    if (!before || !afterOpen) {
      console.error("[background.test] SKIPPED frontmost assertion: probe unavailable");
    } else {
      assert.equal(afterOpen.asn, before.asn, `frontmost changed from ${before.name} to ${afterOpen.name}`);
    }

    runtime = new GordianRuntime({ daemon: { stateDir } });
    await runtime.start();
    const win = await runtime.daemon.controlRequest<{ visible: boolean; focused: boolean; powerBlockerActive: boolean }>(
      "GET",
      "/v1/window"
    );
    assert.equal(win.visible, true, "agent launch still shows the window");
    assert.equal(win.focused, false, "agent launch must not focus the window");
    assert.equal(win.powerBlockerActive, true, "an agent task keeps the app from being suspended");
  });

  for (const state of ["hidden", "minimized"] as const) {
    it(`keeps agent work running at normal speed while the window is ${state}`, async () => {
      await runtime.daemon.controlRequest("POST", "/v1/window", { state });
      const task = await runtime.createTask({ name: `bg-${state}` });
      const page = task.page("p1");
      assert.ok(page);
      const startedAt = Date.now();

      await withinBudget("goto", page.goto(baseUrl));
      await withinBudget("fill", page.fill("#name", state));
      await withinBudget("click", page.click("#go"));
      await withinBudget(
        "timer+rAF DOM change",
        page.waitForFunction(
          (expected: string) => document.getElementById("status")?.textContent === expected,
          `done:${state}`,
          { timeoutMs: STEP_BUDGET_MS }
        )
      );
      const png = await withinBudget("screenshot", page.screenshot());
      assert.ok(png.length > 1000, "screenshot should contain image data");
      assert.equal(png.subarray(1, 4).toString("ascii"), "PNG");
      console.error(`[background.test] ${state}: full flow took ${Date.now() - startedAt}ms`);

      const win = await runtime.daemon.controlRequest<{ visible: boolean; minimized: boolean; focused: boolean }>(
        "GET",
        "/v1/window"
      );
      assert.equal(win.focused, false);
      assert.equal(state === "hidden" ? !win.visible : win.minimized, true, `window should stay ${state}`);
      await task.finish();
      await runtime.daemon.controlRequest("POST", "/v1/window", { state: "shown" });
    });
  }

  it("persists Run in Background and hides instead of quitting on close", async () => {
    const initial = await runtime.daemon.controlRequest<{ runInBackground: boolean }>("GET", "/v1/background");
    assert.equal(initial.runInBackground, false);
    const updated = await runtime.daemon.controlRequest<{ runInBackground: boolean }>("POST", "/v1/background", {
      runInBackground: true
    });
    assert.equal(updated.runInBackground, true);
    const persisted = JSON.parse(await readFile(path.join(stateDir, "background.json"), "utf8")) as {
      runInBackground: boolean;
    };
    assert.equal(persisted.runInBackground, true);
    await assert.rejects(runtime.daemon.controlRequest("POST", "/v1/background", { runInBackground: "yes" }), /boolean/);

    await closeShellWindow(runtime);
    const win = await runtime.daemon.controlRequest<{ visible: boolean; powerBlockerActive: boolean }>("GET", "/v1/window");
    assert.equal(win.visible, false, "closing hides the window");
    assert.equal(win.powerBlockerActive, true);
    const health = await runtime.daemon.controlRequest<{ ok: boolean }>("GET", "/v1/health");
    assert.equal(health.ok, true, "app keeps serving agents after the window is closed");

    await runtime.daemon.controlRequest("POST", "/v1/background", { runInBackground: false });
    const pid = runtime.daemon.currentState?.pid;
    assert.ok(pid);
    await closeShellWindow(runtime);
    const deadline = Date.now() + APP_EXIT_TIMEOUT_MS;
    while (Date.now() < deadline && isAlive(pid)) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(isAlive(pid), false, "with background mode off, closing the window quits");
  });
});

/** Closes the browser window the way the window's close button does. */
async function closeShellWindow(runtime: GordianRuntime): Promise<void> {
  await runtime.daemon.controlRequest("POST", "/v1/window", { state: "closed" });
  await new Promise((resolve) => setTimeout(resolve, CLOSE_SETTLE_MS));
}
