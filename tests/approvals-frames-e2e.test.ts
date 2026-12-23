import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { GordianRuntime, type BrowserStateSnapshot } from "../src/index.js";
import type { DownloadInfo, PendingApproval, ResolvedApproval } from "../src/electron/contracts.js";

const WAIT_MS = 10_000;
const POLL_MS = 100;
const NO_FILE_GRACE_MS = 1_500;
const PRINT_TITLE = "Quarterly report";
const UPLOAD_NAME = "upload-me.txt";
const UPLOAD_TEXT = "hello";
const SAVE_NAME = "notes.txt";
const PDF_MAGIC = "%PDF";

const PAGES: Record<string, string> = {
  "/child": `<!doctype html><title>child</title>
    <input id="cf" type="file" onchange="document.getElementById('co').textContent = [...this.files].map(f => f.name).join(',')">
    <div id="co"></div><button id="cp" onclick="print()">print</button>`,
  "/print": `<!doctype html><title>${PRINT_TITLE}</title><h1>Revenue</h1><p>Numbers go here.</p>
    <script>window.seenMessages = 0; addEventListener("message", () => window.seenMessages++, true);</script>`,
  "/pickers": `<!doctype html><title>pickers</title>
    <button id="open" onclick="showOpenFilePicker({ types: [{ accept: { 'text/plain': ['.txt'] } }] })
      .then(([h]) => h.getFile()).then(async f => (po.textContent = f.name + ':' + await f.text()))
      .catch(e => (po.textContent = 'error:' + e.name))">open</button>
    <button id="save" onclick="showSaveFilePicker({ suggestedName: '${SAVE_NAME}' }).then(async h => {
        const w = await h.createWritable(); await w.write('hello '); await w.write(new Blob(['world'])); await w.close();
        po.textContent = 'saved';
      }).catch(e => (po.textContent = 'error:' + e.name))">save</button>
    <div id="po"></div>`
};

function startServer(): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const child = url.searchParams.get("child");
    const body = url.pathname === "/frame-host" && child
      ? `<!doctype html><title>host</title><iframe id="child" src="${child}" width="600" height="300"></iframe>`
      : PAGES[url.pathname];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(body ?? "not found");
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: typeof addr === "object" && addr ? addr.port : 0 });
    })
  );
}

describe("Approvals: cross-origin frames, print and file pickers never open native panels", () => {
  const servers: http.Server[] = [];
  let mainOrigin = "";
  // A different host and port: a separate site, so Chromium puts the frame in its own process.
  let frameOrigin = "";
  let stateDir = "";
  let controlUrl = "";
  let uploadPath = "";
  let runtime: GordianRuntime;

  async function control<T = Record<string, unknown>>(method: "GET" | "POST", endpoint: string, body?: unknown) {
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
    const res = await control<{ error?: string }>("POST", `/v1/approvals/${encodeURIComponent(id)}/resolve`, decision);
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }

  async function downloads(spaceId: string): Promise<DownloadInfo[]> {
    return (await control<{ downloads: DownloadInfo[] }>("GET", `/v1/downloads?spaceId=${spaceId}`)).body.downloads;
  }

  async function waitForCompleted(spaceId: string, fileName: string): Promise<DownloadInfo> {
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline) {
      const found = (await downloads(spaceId)).find((d) => d.fileName === fileName && d.state === "completed");
      if (found) {
        return found;
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    throw new Error(`No completed download ${fileName} in ${spaceId}`);
  }

  async function waitForText(read: () => Promise<string>, expected: string): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    let shown = "";
    while (Date.now() < deadline) {
      shown = await read();
      if (shown === expected) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    assert.equal(shown, expected);
  }

  async function openAgentPage(name: string, url: string) {
    const task = await runtime.createTask({ name });
    const page = task.page("p1");
    assert.ok(page);
    await page.goto(url);
    return { task, page, spaceId: task.spaceId };
  }

  async function assertPdf(file: string): Promise<void> {
    const bytes = await readFile(file);
    assert.ok(bytes.length > PDF_MAGIC.length, `${file} is empty`);
    assert.equal(bytes.subarray(0, PDF_MAGIC.length).toString("latin1"), PDF_MAGIC);
  }

  before(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "gordian-approvals-frames-e2e-"));
    uploadPath = path.join(stateDir, UPLOAD_NAME);
    await writeFile(uploadPath, UPLOAD_TEXT, "utf8");
    const main = await startServer();
    const frame = await startServer();
    servers.push(main.server, frame.server);
    mainOrigin = `http://127.0.0.1:${main.port}`;
    frameOrigin = `http://localhost:${frame.port}`;
    runtime = new GordianRuntime({ daemon: { stateDir, headless: true } });
    await runtime.start();
    controlUrl = (await runtime.daemon.controlRequest<BrowserStateSnapshot>("GET", "/v1/state")).controlUrl;
  });

  after(async () => {
    await runtime?.close().catch((err: unknown) => console.warn("runtime close failed", err));
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    await rm(stateDir, { recursive: true, force: true });
  });

  it("routes a file chooser and print() inside a cross-origin iframe to approvals", async () => {
    const child = `${frameOrigin}/child`;
    const { task, page, spaceId } = await openAgentPage("frames-file-chooser", `${mainOrigin}/frame-host?child=${encodeURIComponent(child)}`);
    try {
      await page.waitForSelector("css=#cf");
      const crossOrigin = await page.evaluate(
        () => (document.getElementById("child") as HTMLIFrameElement).contentDocument === null
      );
      assert.equal(crossOrigin, true, "the fixture iframe must be cross-origin");
      await page.click("css=#cf");
      const approval = await waitApproval(spaceId, "file-chooser");
      assert.equal(approval.title, "Choose a file to upload");
      await resolveApproval(approval.id, { decision: "allow", files: [uploadPath] });
      await waitForText(() => page.text("css=#co"), UPLOAD_NAME);

      await page.click("css=#cp");
      const pdf = await waitForCompleted(spaceId, "child.pdf");
      await assertPdf(pdf.savePath);
      const { body } = await control<{ history: ResolvedApproval[] }>("GET", "/v1/approvals/history?limit=5");
      assert.equal(body.history.find((h) => h.kind === "print" && h.spaceId === spaceId)?.origin, frameOrigin);
    } finally {
      await task.finish();
    }
  });

  it("prints to a PDF in the download folder under the agent default", async () => {
    const { task, page, spaceId } = await openAgentPage("frames-print-allow", `${mainOrigin}/print`);
    try {
      assert.equal(await page.evaluate(() => String(window.print)), "function print() { [native code] }");
      await page.evaluate(() => window.print());
      const pdf = await waitForCompleted(spaceId, `${PRINT_TITLE}.pdf`);
      assert.ok(pdf.savePath.startsWith(path.join(stateDir, "downloads", "default", spaceId)), pdf.savePath);
      await assertPdf(pdf.savePath);
      assert.equal(await page.evaluate(() => (window as unknown as { seenMessages: number }).seenMessages), 0);
      const { body } = await control<{ history: ResolvedApproval[] }>("GET", "/v1/approvals/history?limit=5");
      const entry = body.history.find((h) => h.kind === "print" && h.spaceId === spaceId);
      assert.equal(entry?.resolvedBy, "policy");
      assert.equal(entry?.title, `Print "${PRINT_TITLE}"`);
    } finally {
      await task.finish();
    }
  });

  it("asks before printing when the policy says so: deny writes nothing, allow honours savePath", async () => {
    await control("POST", "/v1/policy", { agent: { print: "ask" } });
    const { task, page, spaceId } = await openAgentPage("frames-print-ask", `${mainOrigin}/print`);
    try {
      await page.evaluate(() => window.print());
      const denied = await waitApproval(spaceId, "print");
      assert.equal(denied.title, `Print "${PRINT_TITLE}"`);
      assert.equal(denied.detail.url, `${mainOrigin}/print`);
      await resolveApproval(denied.id, { decision: "deny" });
      await new Promise((resolve) => setTimeout(resolve, NO_FILE_GRACE_MS));
      assert.deepEqual(await downloads(spaceId), []);

      const target = path.join(stateDir, "chosen", "report.pdf");
      await page.evaluate(() => window.print());
      await resolveApproval((await waitApproval(spaceId, "print")).id, { decision: "allow", savePath: target });
      await waitForCompleted(spaceId, "report.pdf");
      await assertPdf(target);
    } finally {
      await control("POST", "/v1/policy", { agent: { print: "allow" } });
      await task.finish();
    }
  });

  it("answers showOpenFilePicker through the file-chooser approval", async () => {
    const { task, page, spaceId } = await openAgentPage("frames-open-picker", `${mainOrigin}/pickers`);
    try {
      const sources = await page.evaluate(() => [String((window as unknown as Record<string, unknown>).showOpenFilePicker), String(Function.prototype.toString)]);
      assert.deepEqual(sources, ["function showOpenFilePicker() { [native code] }", "function toString() { [native code] }"]);

      await page.click("css=#open");
      const approval = await waitApproval(spaceId, "file-chooser");
      await resolveApproval(approval.id, { decision: "allow", files: [uploadPath] });
      await waitForText(() => page.text("css=#po"), `${UPLOAD_NAME}:${UPLOAD_TEXT}`);

      await page.click("css=#open");
      await resolveApproval((await waitApproval(spaceId, "file-chooser")).id, { decision: "deny" });
      await waitForText(() => page.text("css=#po"), "error:AbortError");
    } finally {
      await task.finish();
    }
  });

  it("saves showSaveFilePicker output into the download folder", async () => {
    const { task, page, spaceId } = await openAgentPage("frames-save-picker", `${mainOrigin}/pickers`);
    try {
      await page.click("css=#save");
      await waitForText(() => page.text("css=#po"), "saved");
      const saved = await waitForCompleted(spaceId, SAVE_NAME);
      assert.equal(await readFile(saved.savePath, "utf8"), "hello world");
      assert.ok((await stat(saved.savePath)).isFile());
    } finally {
      await task.finish();
    }
  });
});
