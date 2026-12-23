import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { GordianRuntime, type BrowserStateSnapshot } from "../src/index.js";
import type { DownloadInfo, PendingApproval, ResolvedApproval } from "../src/electron/contracts.js";

const DOWNLOAD_NAME = "Client_47.0.16.0.zip";
const DOWNLOAD_BYTES = 64 * 1024;
const SLOW_TAIL_DELAY_MS = 1_500;
const WAIT_MS = 10_000;
const BASIC_USER = "tester";
const BASIC_PASSWORD = "open-sesame";

const FIXTURE_PAGE = `<!doctype html><html><head><title>Approvals fixture</title></head><body>
  <input id="f" type="file" onchange="document.getElementById('o').textContent = [...this.files].map(f => f.name).join(',')">
  <div id="o"></div>
  <a id="dl" href="/download">download</a>
</body></html>`;

function startFixtureServer(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/download") {
      const slow = url.searchParams.has("slow");
      res.writeHead(200, {
        "content-type": "application/zip",
        "content-length": String(DOWNLOAD_BYTES),
        "content-disposition": `attachment; filename="${DOWNLOAD_NAME}"`
      });
      const half = Buffer.alloc(DOWNLOAD_BYTES / 2, 7);
      res.write(half);
      setTimeout(() => res.end(half), slow ? SLOW_TAIL_DELAY_MS : 0);
      return;
    }
    if (url.pathname === "/basic") {
      const expected = `Basic ${Buffer.from(`${BASIC_USER}:${BASIC_PASSWORD}`).toString("base64")}`;
      if (req.headers.authorization !== expected) {
        res.writeHead(401, { "www-authenticate": 'Basic realm="Fixture"' });
        res.end("denied");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<title>welcome</title><p id='ok'>signed in</p>");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(FIXTURE_PAGE);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

describe("Approvals: nothing blocks natively in agent TaskSpaces", () => {
  let server: http.Server;
  let baseUrl = "";
  let stateDir = "";
  let controlUrl = "";
  let runtime: GordianRuntime;

  async function control<T = Record<string, unknown>>(
    method: "GET" | "POST",
    endpoint: string,
    body?: unknown
  ): Promise<{ status: number; body: T }> {
    const res = await fetch(new URL(endpoint, controlUrl), {
      method,
      headers: { "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    return { status: res.status, body: (await res.json()) as T };
  }

  async function waitApproval(spaceId: string, kind: PendingApproval["kind"]): Promise<PendingApproval> {
    const res = await control<{ approval: PendingApproval }>("POST", "/v1/approvals/wait", {
      spaceId,
      kind,
      timeoutMs: WAIT_MS
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.approval;
  }

  async function resolveApproval(id: string, decision: Record<string, unknown>) {
    return control<{ approval?: ResolvedApproval; error?: string }>(
      "POST",
      `/v1/approvals/${encodeURIComponent(id)}/resolve`,
      decision
    );
  }

  async function waitForDownload(spaceId: string, state: DownloadInfo["state"]): Promise<DownloadInfo> {
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline) {
      const { body } = await control<{ downloads: DownloadInfo[] }>("GET", `/v1/downloads?spaceId=${spaceId}`);
      const found = body.downloads.find((d) => d.state === state);
      if (found) {
        return found;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`No ${state} download in ${spaceId}`);
  }

  async function openAgentPage(name: string) {
    const task = await runtime.createTask({ name });
    const page = task.page("p1");
    assert.ok(page);
    await page.goto(baseUrl);
    return { task, page, spaceId: task.spaceId };
  }

  before(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "gordian-approvals-e2e-"));
    server = await startFixtureServer();
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    baseUrl = `http://127.0.0.1:${addr.port}`;
    runtime = new GordianRuntime({ daemon: { stateDir, headless: true } });
    await runtime.start();
    const state = await runtime.daemon.controlRequest<BrowserStateSnapshot>("GET", "/v1/state");
    controlUrl = state.controlUrl;
  });

  after(async () => {
    await runtime?.close().catch((err: unknown) => console.warn("runtime close failed", err));
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true });
  });

  it("saves attachments into the task download folder without a save panel", async () => {
    const { task, page, spaceId } = await openAgentPage("approvals-download");
    await page.evaluate(() => document.getElementById("dl")?.click());
    const done = await waitForDownload(spaceId, "completed");
    assert.equal(done.fileName, DOWNLOAD_NAME);
    assert.equal(done.receivedBytes, DOWNLOAD_BYTES);
    assert.ok(done.savePath.startsWith(path.join(stateDir, "downloads", "default", spaceId)), done.savePath);
    assert.equal((await readFile(done.savePath)).length, DOWNLOAD_BYTES);
    const { body } = await control<{ history: ResolvedApproval[] }>("GET", "/v1/approvals/history?limit=5");
    assert.ok(body.history.some((h) => h.kind === "download" && h.resolvedBy === "policy" && h.spaceId === spaceId));
    await task.finish();
  });

  it("holds downloads while policy is ask, then completes on allow and cancels on deny", async () => {
    await control("POST", "/v1/policy", { agent: { download: "ask" } });
    const { task, page, spaceId } = await openAgentPage("approvals-download-ask");
    try {
      await page.evaluate(() => {
        const link = document.getElementById("dl") as HTMLAnchorElement;
        link.href = "/download?slow=1";
        link.click();
      });
      const approval = await waitApproval(spaceId, "download");
      assert.equal(approval.title, `Allow file download: ${DOWNLOAD_NAME}`);
      await new Promise((resolve) => setTimeout(resolve, SLOW_TAIL_DELAY_MS + 500));
      const held = await waitForDownload(spaceId, "pending-approval");
      assert.ok(held.receivedBytes < DOWNLOAD_BYTES, "the transfer is paused while waiting");

      const allowed = await resolveApproval(approval.id, { decision: "allow" });
      assert.equal(allowed.status, 200);
      const completed = await waitForDownload(spaceId, "completed");
      assert.equal(completed.id, held.id);

      await page.evaluate(() => (document.getElementById("dl") as HTMLAnchorElement).click());
      const second = await waitApproval(spaceId, "download");
      assert.equal((await resolveApproval(second.id, { decision: "deny" })).status, 200);
      await waitForDownload(spaceId, "cancelled");
    } finally {
      await control("POST", "/v1/policy", { agent: { download: "allow" } });
      await task.finish();
    }
  });

  it("turns alert/confirm/prompt into approvals that unblock the page", async () => {
    const { task, page, spaceId } = await openAgentPage("approvals-dialogs");
    const state = () => page.evaluate(() => (window as unknown as { __r?: unknown }).__r);

    await page.evaluate(() => setTimeout(() => ((window as unknown as { __r: unknown }).__r = confirm("Delete it?")), 0));
    const confirmApproval = await waitApproval(spaceId, "dialog");
    assert.equal(confirmApproval.title, "Confirm: Delete it?");
    assert.equal(confirmApproval.detail.dialogType, "confirm");
    const snapshot = await control<BrowserStateSnapshot>("GET", "/v1/state");
    assert.ok(snapshot.body.pendingApprovals.some((a) => a.id === confirmApproval.id));
    await resolveApproval(confirmApproval.id, { decision: "allow" });
    assert.equal(await state(), true);

    await page.evaluate(() => setTimeout(() => ((window as unknown as { __r: unknown }).__r = confirm("Again?")), 0));
    await resolveApproval((await waitApproval(spaceId, "dialog")).id, { decision: "deny" });
    assert.equal(await state(), false);

    await page.evaluate(() => setTimeout(() => {
      alert("Saved");
      (window as unknown as { __r: unknown }).__r = "after-alert";
    }, 0));
    const alertApproval = await waitApproval(spaceId, "dialog");
    assert.equal(alertApproval.title, "Page message: Saved");
    await resolveApproval(alertApproval.id, { decision: "allow" });
    assert.equal(await state(), "after-alert");

    // Electron blocks prompt() in the top frame; subframes reach the browser and are answerable.
    await page.evaluate(() => setTimeout(() => {
      const frame = document.createElement("iframe");
      document.body.appendChild(frame);
      (window as unknown as { __r: unknown }).__r = frame.contentWindow?.prompt("Your name?", "default");
    }, 0));
    const promptApproval = await waitApproval(spaceId, "dialog");
    assert.equal(promptApproval.detail.defaultPrompt, "default");
    await resolveApproval(promptApproval.id, { decision: "allow", promptText: "Gordian" });
    assert.equal(await state(), "Gordian");

    await task.finish();
  });

  it("lets an external CDP client answer the dialog and reports the approval as handled", async () => {
    const { task, page, spaceId } = await openAgentPage("approvals-external-cdp");
    await page.evaluate(() => setTimeout(() => ((window as unknown as { __r: unknown }).__r = confirm("Via CDP?")), 0));
    const approval = await waitApproval(spaceId, "dialog");
    await page.acceptDialog();
    assert.equal(await page.evaluate(() => (window as unknown as { __r?: unknown }).__r), true);

    const listed = await control<{ approvals: PendingApproval[] }>("GET", `/v1/approvals?spaceId=${spaceId}`);
    assert.equal(listed.body.approvals.length, 0);
    const again = await resolveApproval(approval.id, { decision: "deny" });
    assert.equal(again.status, 409, JSON.stringify(again.body));
    await task.finish();
  });

  it("intercepts file choosers and fills the input when allowed with files", async () => {
    const uploadPath = path.join(stateDir, "upload-me.txt");
    await writeFile(uploadPath, "hello", "utf8");
    const { task, page, spaceId } = await openAgentPage("approvals-file-chooser");
    await page.click("css=#f");
    const approval = await waitApproval(spaceId, "file-chooser");
    assert.equal(approval.title, "Choose a file to upload");

    const missing = await resolveApproval(approval.id, { decision: "allow" });
    assert.equal(missing.status, 400, "allow needs files");
    const done = await resolveApproval(approval.id, { decision: "allow", files: [uploadPath] });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    await page.waitForSelector("css=#o");
    const deadline = Date.now() + WAIT_MS;
    let shown = "";
    while (Date.now() < deadline && shown !== "upload-me.txt") {
      shown = await page.evaluate(() => document.getElementById("o")?.textContent ?? "");
    }
    assert.equal(shown, "upload-me.txt");
    await task.finish();
  });

  it("applies the permission policy consistently to requests and checks", async () => {
    const { task, page, spaceId } = await openAgentPage("approvals-permissions");
    const request = () => page.evaluate(() => Notification.requestPermission());
    const current = () => page.evaluate(() => Notification.permission);

    assert.equal(await request(), "denied");
    assert.equal(await current(), "denied");

    await control("POST", "/v1/policy", { agent: { permission: "ask" } });
    try {
      const pendingResult = request();
      const approval = await waitApproval(spaceId, "permission");
      assert.equal(approval.title, "Show notifications");
      assert.equal(approval.detail.permission, "notifications");
      await resolveApproval(approval.id, { decision: "allow" });
      assert.equal(await pendingResult, "granted");
      assert.equal(await current(), "granted");
    } finally {
      await control("POST", "/v1/policy", { agent: { permission: "deny" } });
    }
    await task.finish();
  });

  it("routes getDisplayMedia into an approval instead of a screen picker", async () => {
    const { task, page, spaceId } = await openAgentPage("approvals-screen-share");
    // getDisplayMedia needs a user gesture, so a real click starts it.
    await page.evaluate(() => {
      const button = document.createElement("button");
      button.id = "share";
      button.textContent = "share";
      button.onclick = () => {
        const win = window as unknown as { __share?: string };
        win.__share = "waiting";
        navigator.mediaDevices.getDisplayMedia({ video: true }).then(
          () => (win.__share = "granted"),
          (err: Error) => (win.__share = `rejected:${err.name}`)
        );
      };
      document.body.appendChild(button);
    });
    const outcome = async () => {
      const deadline = Date.now() + WAIT_MS;
      let value = "waiting";
      while (Date.now() < deadline && value === "waiting") {
        value = await page.evaluate(() => (window as unknown as { __share?: string }).__share ?? "waiting");
      }
      return value;
    };

    await page.click("css=#share");
    assert.match(await outcome(), /^rejected:/);
    const history = await control<{ history: ResolvedApproval[] }>("GET", "/v1/approvals/history?limit=5");
    const entry = history.body.history.find((h) => h.spaceId === spaceId && h.detail.permission === "display-capture");
    assert.equal(entry?.resolvedBy, "policy", JSON.stringify(history.body));
    assert.equal(entry?.decision, "deny");

    await control("POST", "/v1/policy", { agent: { permission: "ask" } });
    try {
      await page.evaluate(() => ((window as unknown as { __share?: string }).__share = "waiting"));
      await page.click("css=#share");
      const approval = await waitApproval(spaceId, "permission");
      assert.equal(approval.title, "Share your screen");
      assert.equal(approval.detail.permission, "display-capture");
      assert.equal((await resolveApproval(approval.id, { decision: "deny" })).status, 200);
      assert.match(await outcome(), /^rejected:/);
      const left = await control<{ approvals: PendingApproval[] }>("GET", `/v1/approvals?spaceId=${spaceId}`);
      assert.deepEqual(left.body.approvals, [], "one screen-share request asks exactly once");
    } finally {
      await control("POST", "/v1/policy", { agent: { permission: "deny" } });
    }
    await task.finish();
  });

  it("asks for basic-auth credentials and passes them to the site", async () => {
    const { task, page, spaceId } = await openAgentPage("approvals-basic-auth");
    await page.evaluate((url: string) => setTimeout(() => (location.href = url), 0), `${baseUrl}/basic`);
    const approval = await waitApproval(spaceId, "basic-auth");
    assert.equal(approval.title, `Sign in to ${new URL(baseUrl).host}`);
    assert.equal(approval.detail.realm, "Fixture");
    await resolveApproval(approval.id, { decision: "allow", username: BASIC_USER, password: BASIC_PASSWORD });
    await page.waitForSelector("css=#ok");
    const history = await control<{ history: ResolvedApproval[] }>("GET", "/v1/approvals/history?limit=3");
    assert.equal(JSON.stringify(history.body).includes(BASIC_PASSWORD), false, "credentials never echo back");
    await task.finish();
  });

  it("answers wait with 408 and auto-denies after the policy timeout", async () => {
    const { task, page, spaceId } = await openAgentPage("approvals-timeouts");
    const waited = await control("POST", "/v1/approvals/wait", { spaceId, kind: "certificate", timeoutMs: 150 });
    assert.equal(waited.status, 408);

    await control("POST", "/v1/policy", { timeoutMs: 300 });
    try {
      await page.evaluate(() => setTimeout(() => ((window as unknown as { __r: unknown }).__r = confirm("Expire?")), 0));
      const approval = await waitApproval(spaceId, "dialog");
      assert.ok(approval.expiresAt);
      await new Promise((resolve) => setTimeout(resolve, 700));
      assert.equal(await page.evaluate(() => (window as unknown as { __r?: unknown }).__r), false);
      const history = await control<{ history: ResolvedApproval[] }>("GET", "/v1/approvals/history?limit=5");
      const entry = history.body.history.find((h) => h.id === approval.id);
      assert.equal(entry?.resolvedBy, "timeout");
      assert.equal(entry?.decision, "deny");
    } finally {
      await control("POST", "/v1/policy", { timeoutMs: 5 * 60_000 });
    }
    const policy = await control<{ agent: Record<string, string>; timeoutMs: number }>("GET", "/v1/policy");
    assert.equal(policy.body.agent.dialog, "ask");
    assert.equal(policy.body.timeoutMs, 5 * 60_000);
    await task.finish();
  });
});
