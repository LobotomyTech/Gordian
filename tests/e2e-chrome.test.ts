import { execFile } from "node:child_process";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  AgentiumDaemon,
  AgentiumRuntime,
  findInstalledChromeExecutable,
  resolveChromeLaunchPlan
} from "../src/index.js";
import { runCli } from "../src/cli.js";

const execFileAsync = promisify(execFile);

const plan = resolveChromeLaunchPlan({ userDataDir: os.tmpdir() });
const chromeExecutable = findInstalledChromeExecutable(plan.executableCandidates);

describe("real Chrome E2E & performance benchmark", { skip: !chromeExecutable }, () => {
  let server: http.Server;
  let baseUrl = "";
  let tmpDir = "";
  let runtime: AgentiumRuntime;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "agentium-e2e-"));

    server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");

      if (reqUrl.pathname === "/iframe") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html><body>
            <button id="iframe-btn" onclick="document.body.dataset.iframeClicked='yes'">Iframe Action</button>
          </body></html>`);
        return;
      }

      if (reqUrl.pathname === "/download/sample.txt") {
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "content-disposition": 'attachment; filename="sample.txt"'
        });
        res.end("agentium-isolated-download-ok\n");
        return;
      }

      if (reqUrl.pathname === "/cookie-check") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ cookie: req.headers.cookie ?? "" }));
        return;
      }

      if (reqUrl.pathname === "/captcha") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html><head><title>Just a moment...</title></head>
          <body>
            <div class="cf-turnstile">Verify you are human</div>
          </body></html>`);
        return;
      }

      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html>
          <head><title>Agentium E2E Harness</title></head>
          <body style="height: 1800px;">
            <h1>Agentium Test Surface</h1>
            <form onsubmit="event.preventDefault(); document.getElementById('form-status').textContent = document.getElementById('name-input').value + ':' + document.getElementById('role-select').value;">
              <label for="name-input">Full Name</label>
              <input id="name-input" type="text" />
              <label for="role-select">Role</label>
              <select id="role-select">
                <option value="viewer">Viewer</option>
                <option value="admin">Admin</option>
              </select>
              <button id="submit-btn" type="submit">Submit Form</button>
            </form>
            <div id="form-status">pending</div>

            <button id="hover-btn" onmouseenter="document.getElementById('hover-status').textContent='hovered'">Hover Me</button>
            <div id="hover-status">idle</div>

            <input id="file-input" type="file" aria-label="Upload File" onchange="document.getElementById('file-status').textContent = this.files[0]?.name || 'none'" />
            <div id="file-status">none</div>

            <a id="download-link" href="/download/sample.txt" download="sample.txt">Download File</a>

            <button id="geo-btn" onclick="
              navigator.geolocation.getCurrentPosition(
                (pos) => { document.getElementById('geo-status').textContent = 'granted:' + pos.coords.latitude; },
                (err) => { document.getElementById('geo-status').textContent = 'denied:' + err.code; },
                { timeout: 3000 }
              );
            ">Request Geolocation</button>
            <div id="geo-status">unrequested</div>

            <iframe src="/iframe" title="Embedded Frame" style="width: 300px; height: 120px;"></iframe>

            <script>
              // Probe Runtime.enable side-effect: CDP Runtime.enable serializes console args via getter traps.
              window.__runtimeEnableDetected = false;
              const trap = new Error("cdp-probe");
              Object.defineProperty(trap, "stack", {
                configurable: true,
                get() {
                  window.__runtimeEnableDetected = true;
                  return "probe";
                }
              });
              console.debug(trap);
            </script>
          </body>
        </html>`);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind local HTTP server");
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;

    runtime = new AgentiumRuntime({
      daemon: {
        stateDir: path.join(tmpDir, "state"),
        headless: true
      }
    });
  });

  after(async () => {
    await runtime?.close();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("executes full EGO-parity workflow, stealth, zero-hang permissions, isolation, and latency benchmark", async () => {
    const tStart = performance.now();
    await runtime.start();
    const daemonStartMs = performance.now() - tStart;

    const uploadFile = path.join(tmpDir, "sample-upload.txt");
    await writeFile(uploadFile, "upload-content", "utf8");

    const taskA = await runtime.createTask({
      taskId: "e2e-task-a",
      downloadDir: path.join(tmpDir, "downloads-a")
    });
    const pageA = await taskA.newPage();

    const tGoto = performance.now();
    await pageA.goto(baseUrl);
    const gotoMs = performance.now() - tGoto;

    // 1. Stealth check: navigator.webdriver === false and Runtime.enable trap untouched
    const stealthCheck = await pageA.evaluate(() => ({
      webdriver: navigator.webdriver,
      runtimeEnableDetected: (window as unknown as { __runtimeEnableDetected: boolean })
        .__runtimeEnableDetected
    }));
    assert.equal(stealthCheck.webdriver, false);
    assert.equal(stealthCheck.runtimeEnableDetected, false);

    // 2. Accessibility @ref snapshot (including iframe subtree) & @ref interactions
    const tSnap = performance.now();
    const snap = await pageA.snapshot();
    const snapMs = performance.now() - tSnap;
    const snapText = snap.formatText();

    assert.match(snapText, /\[textbox "Full Name"\]/);
    assert.match(snapText, /\[combobox "Role"\]/);
    assert.match(snapText, /\[button "Submit Form"\]/);
    assert.match(snapText, /\[button "Iframe Action"\]/);

    const nameRef = [...snap.refMap.values()].find(
      (n) => n.role === "textbox" && n.name === "Full Name"
    )?.ref;
    const roleRef = [...snap.refMap.values()].find(
      (n) => n.role === "combobox" && n.name === "Role"
    )?.ref;
    const submitRef = [...snap.refMap.values()].find(
      (n) => n.role === "button" && n.name === "Submit Form"
    )?.ref;
    const geoRef = [...snap.refMap.values()].find(
      (n) => n.role === "button" && n.name === "Request Geolocation"
    )?.ref;

    assert.ok(nameRef && roleRef && submitRef && geoRef);

    const tFill = performance.now();
    await pageA.fill(nameRef, "Alice");
    const fillMs = performance.now() - tFill;

    await pageA.selectOption(roleRef, "admin");

    const tClick = performance.now();
    await pageA.click(submitRef);
    const clickMs = performance.now() - tClick;

    const formStatus = await pageA.evaluate(
      () => document.getElementById("form-status")?.textContent
    );
    assert.equal(formStatus, "Alice:admin");

    await pageA.hover("#hover-btn");
    assert.equal(
      await pageA.evaluate(() => document.getElementById("hover-status")?.textContent),
      "hovered"
    );

    await pageA.scroll(0, 150);
    assert.ok((await pageA.evaluate(() => window.scrollY)) > 0);

    // 3. File upload & isolated download
    await pageA.setInputFiles("#file-input", [uploadFile]);
    assert.equal(
      await pageA.evaluate(() => document.getElementById("file-status")?.textContent),
      "sample-upload.txt"
    );

    const dl = await pageA.waitForDownload(() => pageA.click("#download-link"));
    assert.equal(dl.suggestedFilename, "sample.txt");
    const savedPath = await dl.saveAs(path.join(tmpDir, "verified-download.txt"));
    assert.equal(existsSync(savedPath), true);
    assert.equal(await readFile(savedPath, "utf8"), "agentium-isolated-download-ok\n");

    // 4. Geolocation permission auto-handling: never prompts or hangs!
    const tGeo = performance.now();
    await pageA.click(geoRef);
    await pageA.waitForFunction(
      () => (document.getElementById("geo-status")?.textContent ?? "") !== "unrequested",
      undefined,
      { timeoutMs: 2000 }
    );
    const geoResolveMs = performance.now() - tGeo;
    const geoStatus = await pageA.evaluate(
      () => document.getElementById("geo-status")?.textContent
    );
    assert.match(String(geoStatus), /^denied:/);
    assert.ok(geoResolveMs < 2000, `Geolocation should resolve immediately without prompt hang`);

    // Also verify granted permission policy works cleanly on an isolated context
    const taskGeoGranted = await runtime.createTask({
      taskId: "e2e-geo-granted",
      permissionMatrix: {
        defaults: { geolocation: "denied" },
        rules: [{ originPattern: baseUrl, permissions: { geolocation: "granted" } }]
      }
    });
    const pageGeo = await taskGeoGranted.newPage(baseUrl);
    const permState = await pageGeo.evaluate(async () => {
      const status = await navigator.permissions.query({ name: "geolocation" });
      return status.state;
    });
    assert.equal(permState, "granted");
    await taskGeoGranted.finish();

    // 5. Routine page does NOT trigger handOff; CAPTCHA page DOES trigger handOff
    const normalAssessment = await taskA.inspectChallenge(pageA);
    assert.equal(normalAssessment.requiresTakeover, false);

    await pageA.goto(`${baseUrl}/captcha`);
    const captchaAssessment = await taskA.inspectChallenge(pageA);
    assert.equal(captchaAssessment.requiresTakeover, true);
    assert.equal(captchaAssessment.gateType, "captcha");

    const ticket = await taskA.handOff(pageA, captchaAssessment);
    assert.equal(ticket.status, "awaiting_human");
    const resumed = taskA.resume(ticket.ticketId, "Solved Turnstile");
    assert.equal(resumed.status, "resumed");

    await taskA.finish();

    // 6. Dual-task cookie isolation (no cross-task contamination or wipe)
    const domain = new URL(baseUrl).hostname;
    runtime.registry.register({
      id: "e2e-session-tpl",
      version: 1,
      createdAt: new Date().toISOString(),
      cookies: [{ name: "session", value: "base_user", domain, path: "/" }]
    });

    const isoA = await runtime.createTask({ taskId: "iso-a", templateId: "e2e-session-tpl" });
    const isoB = await runtime.createTask({ taskId: "iso-b", templateId: "e2e-session-tpl" });

    const pIsoA = await isoA.newPage(baseUrl);
    const pIsoB = await isoB.newPage(baseUrl);

    await pIsoA.evaluate(() => {
      document.cookie = "session=mutated_by_a; path=/";
    });

    const resA = await pIsoA.fetch("/cookie-check");
    const resB = await pIsoB.fetch("/cookie-check");
    assert.match(JSON.parse(resA.body).cookie, /session=mutated_by_a/);
    assert.match(JSON.parse(resB.body).cookie, /session=base_user/);

    await isoA.finish();
    const resBAfterDispose = await pIsoB.fetch("/cookie-check");
    assert.match(JSON.parse(resBAfterDispose.body).cookie, /session=base_user/);
    await isoB.finish();

    console.log(
      JSON.stringify(
        {
          benchmark: {
            chromeExecutable,
            daemonStartMs: Number(daemonStartMs.toFixed(1)),
            gotoMs: Number(gotoMs.toFixed(1)),
            snapshotMs: Number(snapMs.toFixed(1)),
            fillMs: Number(fillMs.toFixed(1)),
            clickMs: Number(clickMs.toFixed(1)),
            geolocationAutoDenyMs: Number(geoResolveMs.toFixed(1))
          }
        },
        null,
        2
      )
    );
  });

  it("cleans stale DevToolsActivePort when restarting daemon on the same userDataDir", async () => {
    const restartStateDir = path.join(tmpDir, "restart-state");
    const sharedUserDir = path.join(tmpDir, "restart-profile");
    await mkdir(sharedUserDir, { recursive: true });
    // Inject a stale DevToolsActivePort from a simulated crashed session.
    await writeFile(
      path.join(sharedUserDir, "DevToolsActivePort"),
      "59999\n/devtools/browser/stale-id\n",
      "utf8"
    );

    const daemon = new AgentiumDaemon({
      stateDir: restartStateDir,
      userDataDir: sharedUserDir,
      headless: true
    });

    try {
      const first = await daemon.start();
      assert.ok(!first.webSocketDebuggerUrl.includes("59999"));
      await daemon.stop();

      // Re-create stale file before consecutive restart on identical userDataDir.
      await writeFile(
        path.join(sharedUserDir, "DevToolsActivePort"),
        "59998\n/devtools/browser/stale-id-2\n",
        "utf8"
      );
      const second = await daemon.start();
      assert.ok(!second.webSocketDebuggerUrl.includes("59998"));
      const cdp = await daemon.getClient();
      const ver = await cdp.send<{ product: string }>("Browser.getVersion");
      assert.match(ver.product, /Chrome/);
    } finally {
      await daemon.stop();
    }
  });

  it("loads unpacked extensions via CDP, automates chrome-extension:// UI and content scripts, and injects cookies via Network.setCookies", async () => {
    const extRoot = path.join(tmpDir, "e2e-ext");
    await mkdir(extRoot, { recursive: true });
    await writeFile(
      path.join(extRoot, "manifest.json"),
      JSON.stringify(
        {
          manifest_version: 3,
          name: "Agentium E2E Ext",
          version: "1.0.0",
          action: { default_popup: "popup.html" },
          content_scripts: [
            {
              matches: [`${baseUrl}/*`],
              js: ["content.js"]
            }
          ]
        },
        null,
        2
      )
    );
    await writeFile(
      path.join(extRoot, "popup.html"),
      `<!doctype html><html><body>
        <input id="ext-input" aria-label="Ext Input" type="text" />
        <button id="ext-btn" type="button">Apply Ext</button>
        <div id="ext-out">idle</div>
        <script src="popup.js"></script>
      </body></html>`
    );
    await writeFile(
      path.join(extRoot, "popup.js"),
      `document.getElementById("ext-btn").addEventListener("click", () => {
        document.getElementById("ext-out").textContent = document.getElementById("ext-input").value;
      });`
    );
    await writeFile(
      path.join(extRoot, "content.js"),
      `const btn = document.createElement("button");
       btn.id = "agentium-ext-injected-btn";
       btn.textContent = "Injected By Extension";
       btn.addEventListener("click", () => { btn.textContent = "Clicked Injected"; });
       document.body.appendChild(btn);`
    );

    const extRuntime = new AgentiumRuntime({
      daemon: {
        stateDir: path.join(tmpDir, "ext-runtime-state"),
        headless: true
      },
      extensions: [extRoot, path.join(tmpDir, "missing-extension-dir")]
    });

    try {
      await extRuntime.start();
      const report = extRuntime.getExtensionReport();
      assert.equal(report.loaded.length, 1);
      assert.equal(report.failed.length, 1);

      const extId = report.loaded[0]!.id;
      const task = await extRuntime.createTask({ taskId: "ext-auto-task" });

      // 1. Open chrome-extension://<id>/popup.html and operate via @ref
      const popupPage = await task.openExtensionPage(extId, "popup.html");
      const popupSnap = await popupPage.snapshot();
      const inputRef = [...popupSnap.refMap.values()].find((n) => n.role === "textbox")?.ref;
      const btnRef = [...popupSnap.refMap.values()].find((n) => n.role === "button")?.ref;
      assert.ok(inputRef && btnRef);

      await popupPage.fill(inputRef, "ext-v02-ok");
      await popupPage.click(btnRef);
      assert.equal(
        await popupPage.evaluate(() => document.getElementById("ext-out")?.textContent),
        "ext-v02-ok"
      );

      // 2. Host page content script injection + @ref click + Network.setCookies injection
      const hostPage = await task.newPage(baseUrl);
      await hostPage.waitForSelector("#agentium-ext-injected-btn", 5000);
      const hostSnap = await hostPage.snapshot();
      const injectedRef = [...hostSnap.refMap.values()].find(
        (n) => n.role === "button" && n.name === "Injected By Extension"
      )?.ref;
      assert.ok(injectedRef);
      await hostPage.click(injectedRef);
      assert.equal(
        await hostPage.evaluate(
          () => document.getElementById("agentium-ext-injected-btn")?.textContent
        ),
        "Clicked Injected"
      );

      const domain = new URL(baseUrl).hostname;
      await task.injectCookies(hostPage, [
        { name: "net_injected", value: "yes_v02", domain, path: "/" }
      ]);
      const cookieRes = await hostPage.fetch("/cookie-check");
      assert.match(JSON.parse(cookieRes.body).cookie, /net_injected=yes_v02/);

      await task.finish();
      await extRuntime.uninstallExtension(extId);
    } finally {
      await extRuntime.close();
    }
  });

  it("serves live TakeoverServer Web UI + WebSocket screencast and relays clicks to resolve 2FA/CAPTCHA", async () => {
    const tkoRuntime = new AgentiumRuntime({
      daemon: {
        stateDir: path.join(tmpDir, "tko-state"),
        headless: true
      },
      enableTakeoverServer: true,
      takeoverServerPort: 0
    });

    try {
      await tkoRuntime.start();
      const baseTakeover = tkoRuntime.getTakeoverServer()!.baseUrl;
      const task = await tkoRuntime.createTask({ taskId: "tko-live" });
      const page = await task.newPage(`${baseUrl}/captcha`);

      const assessment = await task.inspectChallenge(page);
      assert.equal(assessment.requiresTakeover, true);
      const ticket = await task.handOff(page, assessment);
      assert.ok(ticket.takeoverEndpoint.startsWith(baseTakeover));

      const pageHtml = await (await fetch(ticket.takeoverEndpoint)).text();
      assert.match(pageHtml, /AGENTIUM \/\/ TAKEOVER/);
      assert.match(pageHtml, /Mark Resolved/);

      const pngResp = await fetch(`${baseTakeover}/api/tickets/${ticket.ticketId}/screenshot`);
      assert.equal(pngResp.status, 200);
      const pngBytes = Buffer.from(await pngResp.arrayBuffer());
      assert.equal(pngBytes.subarray(0, 4).toString("hex"), "89504e47");

      // Connect over WebSocket and verify live screencast frame arrives.
      const wsUrl = `${baseTakeover.replace(/^http/, "ws")}/ws/takeover/${ticket.ticketId}`;
      const frameMsg = await new Promise<{ type: string; data: string }>((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("Timed out waiting for live takeover screencast frame"));
        }, 5000);
        ws.addEventListener("message", (ev) => {
          const parsed = JSON.parse(String(ev.data)) as { type: string; data: string };
          if (parsed.type === "frame" && parsed.data) {
            clearTimeout(timer);
            ws.close();
            resolve(parsed);
          }
        });
        ws.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new Error("Takeover WebSocket connection failed"));
        });
      });
      assert.equal(frameMsg.type, "frame");
      assert.ok(frameMsg.data.length > 100);

      // Resolve via HTTP POST and ensure waitForTakeover unblocks cleanly.
      const waitPromise = task.waitForTakeover(ticket.ticketId, 5000);
      const resolveResp = await fetch(`${baseTakeover}/api/tickets/${ticket.ticketId}/resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ note: "Human solved via live console" })
      });
      assert.equal(resolveResp.status, 200);
      const resolved = await waitPromise;
      assert.equal(resolved.status, "resumed");
      assert.equal(resolved.resolutionNote, "Human solved via live console");

      // Verify EGO-parity selectors (`loc=role:`, `ref=`, `>> nth=`) & keyboard chords on normal page.
      await page.goto(baseUrl);
      await page.snapshot();
      await page.fill("loc=role:textbox[name='Full Name']", "OldName");
      await page.press("ControlOrMeta+a", "loc=role:textbox[name='Full Name']");
      await page.keyboard.paste("Bob");
      await page.selectOption("loc=role:combobox[name='Role']", "admin");
      await page.click("loc=role:button[name*='Submit'] >> nth=0");
      assert.equal(
        await page.evaluate(() => document.getElementById("form-status")?.textContent),
        "Bob:admin"
      );

      await task.finish();
    } finally {
      await tkoRuntime.close();
    }
  });

  it("supports end-to-end CLI workflow: profile cookie seeding, multi-task isolation, upload, tabs, and `run -e`", async () => {
    const cliStateDir = path.join(tmpDir, "cli-e2e-state");
    const cliProfileDir = path.join(cliStateDir, "profiles", "cli-test");
    await mkdir(cliProfileDir, { recursive: true });
    const domain = new URL(baseUrl).hostname;
    await writeFile(
      path.join(cliProfileDir, "agentium-cookies.json"),
      JSON.stringify([{ name: "cli_session", value: "p8_seeded_ok", domain, path: "/" }]),
      { encoding: "utf8", mode: 0o600 }
    );

    const cliUpload = path.join(tmpDir, "cli-upload.txt");
    await writeFile(cliUpload, "cli-upload-data", "utf8");

    try {
      assert.equal(
        await runCli(["daemon", "start", "--headless", "--profile", "cli-test", "--state-dir", cliStateDir]),
        0
      );
      // Task A inherits seeded profile cookies automatically
      assert.equal(
        await runCli(["open", `${baseUrl}/cookie-check`, "--task", "alpha", "--state-dir", cliStateDir]),
        0
      );
      const alphaText = await runCliCapture(["text", "--task", "alpha", "--state-dir", cliStateDir]);
      assert.match(alphaText, /cli_session=p8_seeded_ok/);

      // Task B with --isolated starts clean without Task A's seeded cookies
      assert.equal(
        await runCli([
          "open",
          `${baseUrl}/cookie-check`,
          "--task",
          "beta",
          "--isolated",
          "--state-dir",
          cliStateDir
        ]),
        0
      );
      const betaText = await runCliCapture(["text", "--task", "beta", "--state-dir", cliStateDir]);
      assert.doesNotMatch(betaText, /cli_session=p8_seeded_ok/);

      // Fill shifts AX tree nodes, yet persisted snapshot refs keep @e15 pointing at the file input!
      assert.equal(await runCli(["open", baseUrl, "--task", "alpha", "--state-dir", cliStateDir]), 0);
      assert.equal(
        await runCli(["fill", "@e4", "CliUser", "--task", "alpha", "--state-dir", cliStateDir]),
        0
      );
      assert.equal(
        await runCli(["upload", "@e15", cliUpload, "--task", "alpha", "--state-dir", cliStateDir]),
        0
      );
      const fileText = await runCliCapture(["text", "#file-status", "--task", "alpha", "--state-dir", cliStateDir]);
      assert.equal(fileText.trim(), "cli-upload.txt");

      assert.equal(
        await runCli([
          "run",
          "-e",
          `const t = await taskSpace("script-task"); const p = await t.newPage(${JSON.stringify(baseUrl)}); console.log(await p.title());`,
          "--state-dir",
          cliStateDir
        ]),
        0
      );
    } finally {
      await runCli(["daemon", "stop", "--state-dir", cliStateDir]).catch(() => undefined);
    }
  });

  it("defaults to headful background mode without stealing macOS foreground focus and supports --headless and restart", async () => {
    const headfulStateDir = path.join(tmpDir, "headful-bg-state");
    const getFrontmostApp = async (): Promise<string | undefined> => {
      if (process.platform !== "darwin") return undefined;
      try {
        const { stdout } = await execFileAsync("osascript", [
          "-e",
          'tell application "System Events" to get name of first application process whose frontmost is true'
        ]);
        return stdout.trim();
      } catch {
        return undefined;
      }
    };

    const frontBefore = await getFrontmostApp();

    try {
      const startOut = await runCliCapture(["daemon", "start", "--state-dir", headfulStateDir]);
      const started = JSON.parse(startOut) as { headless: boolean };
      assert.equal(started.headless, false);

      assert.equal(await runCli(["open", baseUrl, "--state-dir", headfulStateDir]), 0);
      assert.equal(await runCli(["fill", "@e4", "BgUser", "--state-dir", headfulStateDir]), 0);
      assert.equal(await runCli(["click", "@e10", "--state-dir", headfulStateDir]), 0);

      if (frontBefore && !frontBefore.toLowerCase().includes("chrome")) {
        const frontAfter = await getFrontmostApp();
        assert.notEqual(
          frontAfter,
          "Google Chrome",
          `Headful background automation must not steal focus from ${frontBefore}`
        );
      }

      const restartOut = await runCliCapture(["daemon", "restart", "--state-dir", headfulStateDir]);
      const restarted = JSON.parse(restartOut) as { headless: boolean };
      assert.equal(restarted.headless, false);

      const headlessOut = await runCliCapture([
        "daemon",
        "start",
        "--headless",
        "--state-dir",
        headfulStateDir
      ]);
      assert.equal((JSON.parse(headlessOut) as { headless: boolean }).headless, true);
    } finally {
      await runCli(["daemon", "stop", "--state-dir", headfulStateDir]).catch(() => undefined);
    }
  });
});

async function runCliCapture(argv: readonly string[]): Promise<string> {
  const chunks: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    chunks.push(args.map((a) => String(a)).join(" "));
  };
  try {
    await runCli(argv);
  } finally {
    console.log = origLog;
  }
  return chunks.join("\n");
}
