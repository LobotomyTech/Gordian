import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  DialogOpenError,
  GordianRuntime,
  PageCrashedError,
  SelectorSyntaxError,
  type GordianPage,
  type TaskSession
} from "../src/index.js";

/** Fail-fast ceiling: every interrupted call must return well before the 15s CDP default. */
const FAST_MS = 3_000;

function html(title: string, body: string): string {
  return `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
}

async function elapsed<T>(op: () => Promise<T>): Promise<{ ms: number; result?: T; error?: unknown }> {
  const start = Date.now();
  try {
    return { ms: Date.now() - start, result: await op() };
  } catch (error) {
    return { ms: Date.now() - start, error };
  }
}

describe("page runtime under Electron (dialogs, navigation, crashes, frames, actionability)", () => {
  let stateDir = "";
  let base = "";
  let innerBase = "";
  const sockets = new Set<Socket>();
  const servers: http.Server[] = [];
  let runtime: GordianRuntime;
  let task: TaskSession;
  let page: GordianPage;

  const pages: Record<string, () => string> = {
    "/": () =>
      html("Home", `<button id="alert" onclick="alert('hello')">Alert</button><div id="out">idle</div>`),
    "/icon-button": () =>
      html(
        "Icon button",
        `<div class="download-btn" onclick="document.getElementById('out').textContent='downloading'"><i class="icon"></i>Download client</div>
         <div id="out">idle</div>`
      ),
    "/missing": () => html("Missing", "gone"),
    "/hash": () => html("Hash", `<h1 id="top">Top</h1><div style="height:3000px"></div><h2 id="sec">Section</h2>`),
    "/overlay": () =>
      html(
        "Overlay",
        `<button id="target" onclick="document.getElementById('out').textContent='clicked'">Go</button>
         <button id="off" disabled onclick="document.getElementById('out').textContent='bad'">Off</button>
         <div id="overlay" class="modal shade" style="position:fixed;inset:0;background:rgba(0,0,0,.2)"></div>
         <div id="out">idle</div>`
      ),
    "/frames": () =>
      html(
        "Frames",
        `<iframe id="cross-port" src="${innerBase}/inner" style="width:300px;height:120px"></iframe>`
      ),
    "/popup": () => html("Popup", `<a id="open" href="/" target="_blank">Open</a>`),
    "/tall": () =>
      html("Tall", `<button id="top-btn">Top button</button><div style="height:6000px"></div><button id="far-btn">Far button</button>`),
    "/deep": () => {
      const depth = 120;
      return html(
        "Deep",
        `${"<div>".repeat(depth)}<button id="deep-btn">Deep button</button>${"</div>".repeat(depth)}
         <input type="checkbox" id="cb" aria-label="Agree" checked>`
      );
    },
    "/inner": () =>
      html("Inner", `<button id="inner-btn" onclick="document.getElementById('inner-out').textContent='inner clicked'">Inner</button><div id="inner-out">idle</div>`)
  };

  const listen = async (): Promise<string> => {
    const server = http.createServer((req, res) => {
      const url = req.url ?? "/";
      if (url === "/hang") {
        res.writeHead(200, { "content-type": "text/html" });
        res.write("<!doctype html><title>Stuck</title>");
        return;
      }
      const render = pages[url.split("?")[0]!];
      res.writeHead(url === "/missing" ? 404 : render ? 200 : 404, { "content-type": "text/html" });
      res.end(render ? render() : "not found");
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.once("close", () => sockets.delete(s));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    return `http://127.0.0.1:${addr.port}`;
  };

  before(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "gordian-page-e2e-"));
    base = await listen();
    innerBase = await listen(); // same host, other port: same-site, rendered in-process
    runtime = new GordianRuntime({ daemon: { stateDir, headless: true } });
    task = await runtime.createTask({ name: "page-e2e" });
    page = task.page("p1")!;
  });

  after(async () => {
    try {
      await runtime?.close();
    } finally {
      for (const s of sockets) s.destroy();
      await Promise.all(servers.map((srv) => new Promise<void>((resolve) => srv.close(() => resolve()))));
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it("fails fast on an open JS dialog and recovers after accepting it", async () => {
    await page.goto(`${base}/`);
    const clicked = await elapsed(() => page.click("#alert"));
    assert.ok(clicked.error instanceof DialogOpenError, String(clicked.error));
    assert.ok(clicked.ms < FAST_MS, `click took ${clicked.ms}ms`);
    assert.match((clicked.error as Error).message, /alert dialog is open \("hello"\)/);

    const title = await elapsed(() => page.title());
    assert.ok(title.error instanceof DialogOpenError);
    assert.ok(title.ms < FAST_MS);

    assert.equal((await page.waitForDialog(1_000)).message, "hello");
    await page.acceptDialog();
    assert.equal(await page.title(), "Home");

    const waiting = page.waitForDialog(5_000);
    await page.evaluate(() => {
      setTimeout(() => alert("later"), 50);
    });
    assert.equal((await waiting).message, "later");
    await page.dismissDialog();
  });

  it("bounds navigation, stops stalled loads and reports status and same-document moves", async () => {
    const hung = await elapsed(() => page.goto(`${base}/hang`, { timeoutMs: 1_200 }));
    assert.match(String(hung.error), /Timed out after 1200ms loading/);
    assert.ok(hung.ms < FAST_MS);

    assert.deepEqual(await page.goto(`${base}/missing`), { status: 404, url: `${base}/missing` });
    assert.equal((await page.goto(`${base}/hash`)).status, 200);
    const hash = await elapsed(() => page.goto(`${base}/hash#sec`, { timeoutMs: 5_000 }));
    assert.equal(hash.error, undefined);
    assert.ok(hash.ms < FAST_MS);
    assert.equal(hash.result?.url, `${base}/hash#sec`);
  });

  it("evaluate and waitForFunction honour their timeouts", async () => {
    const neverSettles = await elapsed(() => page.evaluate("new Promise(() => {})", undefined, { timeoutMs: 500 }));
    assert.match(String(neverSettles.error), /Timed out \(500ms\)/);
    const busyLoop = await elapsed(() => page.evaluate("for (;;) {}", undefined, { timeoutMs: 500 }));
    assert.match(String(busyLoop.error), /Timed out \(500ms\)/);
    assert.ok(busyLoop.ms < FAST_MS);
    assert.equal(await page.evaluate("1 + 1"), 2, "renderer usable after the runaway script");

    const predicate = await elapsed(() => page.waitForFunction("false", undefined, { timeoutMs: 400 }));
    assert.match(String(predicate.error), /Timed out \(400ms\)/);
    assert.ok(predicate.ms < FAST_MS);
  });

  it("clicks text inside an element that also holds an icon", async () => {
    await page.goto(`${base}/icon-button`);
    await page.click("text=Download client");
    assert.equal(await page.evaluate(() => document.getElementById("out")?.textContent), "downloading");
  });

  it("checks actionability: covered, disabled, then clickable", async () => {
    await page.goto(`${base}/overlay`);
    const covered = await elapsed(() => page.click("#target", { timeoutMs: 600 }));
    assert.match(String(covered.error), /covered by <div#overlay\.modal\.shade>/);
    assert.equal(await page.text("#out"), "idle");

    await page.evaluate(() => document.getElementById("overlay")?.remove());
    await assert.rejects(page.click("#off", { timeoutMs: 300 }), /it is disabled/);
    await page.click("#target");
    assert.equal(await page.text("#out"), "clicked");
  });

  it("finds selectors inside same-site cross-port iframes and rejects invalid CSS", async () => {
    await page.goto(`${base}/frames`);
    await page.waitForSelector("#inner-btn", { timeoutMs: 5_000 });
    await page.click("#inner-btn");
    assert.equal(await page.text("#inner-out"), "inner clicked");

    await assert.rejects(page.click("##bad"), SelectorSyntaxError);
    await page.goto(`${base}/`);
    await page.waitForSelector("#inner-btn", { state: "detached", timeoutMs: 1_000 });
    await page.waitForSelector("#out", { state: "visible", timeoutMs: 1_000 });
  });

  it("tracks popups opened by the page", async () => {
    await page.goto(`${base}/popup`);
    const popup = await task.waitForPopup(() => page.click("#open"));
    assert.notEqual(popup.targetId, page.targetId);
    await popup.waitForLoadState("load", 5_000);
    assert.equal(await popup.title(), "Home");
    assert.ok(task.pages().includes(popup));
    await popup.close();
    await task.syncPages();
  });

  it("snapshots respect viewport scope, deep nesting and checked state", async () => {
    await page.goto(`${base}/tall`);
    const viewport = (await page.snapshot({ scope: "viewport" })).formatText();
    assert.match(viewport, /Top button/);
    assert.doesNotMatch(viewport, /Far button/);
    assert.match((await page.snapshot({ scope: "full_page" })).formatText(), /Far button/);

    await page.goto(`${base}/deep`);
    const deep = (await page.snapshot()).formatText();
    assert.match(deep, /\[button "Deep button"\]/);
    assert.match(deep, /\[checkbox "Agree"\] \(checked\)/);
  });

  it("reports a renderer crash immediately and recovers with reload", async () => {
    await page.goto(`${base}/`);
    await assert.rejects(page.send("Page.crash"), PageCrashedError);
    const title = await elapsed(() => page.title());
    assert.ok(title.error instanceof PageCrashedError);
    assert.match((title.error as Error).message, /reload\(\) or goto\(\)/);
    assert.ok(title.ms < FAST_MS);
    await page.reload(10_000);
    assert.equal(await page.title(), "Home");
  });

  it("re-attaches under a new session after the browser connection drops", async () => {
    const before = page.sessionId;
    const socket = (page.cdp as unknown as { ws?: WebSocket }).ws;
    assert.ok(socket);
    await new Promise<void>((resolve) => {
      socket.addEventListener("close", () => resolve(), { once: true });
      socket.close();
    });
    assert.equal(await page.title(), "Home");
    assert.notEqual(page.sessionId, before);
  });

  it("validates upload paths before touching the page", async () => {
    await assert.rejects(page.setInputFiles("#out", "/definitely/not/here.txt"), /File not found/);
  });
});
