import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { GordianRuntime, type GordianPage } from "../src/index.js";

const FORM_PAGE = `<!doctype html><html><head><title>Forms</title></head><body>
  <input id="name" type="text">
  <textarea id="notes"></textarea>
  <input id="agree" type="checkbox" onclick="window.clicks = (window.clicks || 0) + 1">
  <label id="news-label"><input id="news" type="checkbox" checked> Newsletter</label>
  <input id="locked" type="checkbox" onclick="event.preventDefault()">
  <input id="r1" type="radio" name="size" value="s" checked>
  <input id="r2" type="radio" name="size" value="m">
  <div id="sw" role="switch" aria-checked="false" tabindex="0" style="width:40px;height:20px;background:#ccc"
       onclick="this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true'))"></div>
  <div style="position:relative">
    <input id="covered" type="checkbox">
    <div id="cover" style="position:absolute;inset:-4px;background:#fff"></div>
  </div>
  <button id="btn" type="button">Go</button>
  <input id="submit" type="submit" value="Send">
  <input id="file" type="file">
  <select id="color"><option value="r">Red</option><option value="g" selected>Green</option><option value="b" disabled>Blue</option></select>
  <select id="tags" multiple><option value="a">A</option><option value="b">B</option><option value="c">C</option></select>
  <div id="plain">plain</div>
</body></html>`;

describe("page form actions under Electron (fill guards, strict selectOption, check/uncheck)", () => {
  let stateDir = "";
  let server: http.Server;
  let runtime: GordianRuntime;
  let page: GordianPage;
  let url = "";

  const prop = (selector: string, key: string): Promise<unknown> =>
    page.evaluate(([sel, k]: [string, string]) => (document.querySelector(sel) as unknown as Record<string, unknown>)[k], [selector, key]);

  before(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "gordian-forms-e2e-"));
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(FORM_PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    url = `http://127.0.0.1:${addr.port}/`;
    runtime = new GordianRuntime({ daemon: { stateDir, headless: true } });
    page = (await runtime.createTask({ name: "forms" })).page("p1")!;
  });

  after(async () => {
    try {
      await runtime?.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it("fill rejects non-text controls with the element type and the right method", async () => {
    await page.goto(url);
    const cases: Array<[string, RegExp]> = [
      ["#agree", /<input type="checkbox" id="agree"> is a checkbox; use check\(\) or uncheck\(\)/],
      ["#r2", /is a radio; use check\(\)/],
      ["#btn", /<button id="btn"> is a button; use click\(\)/],
      ["#submit", /<input type="submit" id="submit"> is a button; use click\(\)/],
      ["#file", /is a file input; use setInputFiles\(\)/],
      ["#color", /<select id="color"> is a drop-down list; use selectOption\(\)/],
      ["#plain", /<div id="plain"> is not a text field/]
    ];
    for (const [target, message] of cases) {
      await assert.rejects(page.fill(target, "x"), message, target);
    }
    assert.equal(await prop("#agree", "checked"), false, "rejected fill must not touch the element");

    await page.fill("#name", "Ada");
    await page.fill("#notes", "line");
    assert.equal(await prop("#name", "value"), "Ada");
    assert.equal(await prop("#notes", "value"), "line");
  });

  it("selectOption validates before changing anything", async () => {
    await page.goto(url);
    await assert.rejects(page.selectOption("#color", "Purple"), /No option "Purple" in <select id="color">\. Available: "Red", "Green", "Blue"/);
    assert.equal(await prop("#color", "value"), "g", "selection kept after unknown option");
    await assert.rejects(page.selectOption("#color", "b"), /Option "Blue" .* is disabled/);
    await assert.rejects(page.selectOption("#color", ["r", "g"]), /accepts one option, but 2 were given/);
    await assert.rejects(page.selectOption("#name", "x"), /<input type="text" id="name"> is not a drop-down list/);
    assert.equal(await prop("#color", "value"), "g");

    assert.deepEqual(await page.selectOption("#color", "Red"), ["r"]);
    assert.equal(await prop("#color", "value"), "r");
    assert.deepEqual(await page.selectOption("#tags", ["a", "C"]), ["a", "c"]);
  });

  it("check/uncheck toggle checkboxes, labels and switches, and are idempotent", async () => {
    await page.goto(url);
    await page.check("#agree");
    assert.equal(await prop("#agree", "checked"), true);
    await page.check("#agree");
    assert.equal(await page.evaluate("window.clicks"), 1, "already checked: no second click");
    await page.uncheck("#agree");
    assert.equal(await prop("#agree", "checked"), false);
    await page.uncheck("#agree");
    assert.equal(await page.evaluate("window.clicks"), 2);

    await page.uncheck("#news-label");
    assert.equal(await prop("#news", "checked"), false);

    await page.check("#sw");
    assert.equal(await page.evaluate("document.getElementById('sw').getAttribute('aria-checked')"), "true");
    await page.uncheck("#sw");
    assert.equal(await page.evaluate("document.getElementById('sw').getAttribute('aria-checked')"), "false");
  });

  it("radios check but refuse to uncheck", async () => {
    await page.goto(url);
    await page.check("#r2");
    assert.equal(await prop("#r2", "checked"), true);
    assert.equal(await prop("#r1", "checked"), false);
    await assert.rejects(page.uncheck("#r2"), /is a radio button; check another option in its group/);
    await page.uncheck("#r1"); // already unchecked: allowed no-op
  });

  it("reports clicks that do not change the state, blocked clicks and wrong targets", async () => {
    await page.goto(url);
    await assert.rejects(page.check("#locked"), /Clicking #locked did not check <input type="checkbox" id="locked">; it is still unchecked/);
    await assert.rejects(page.check("#covered", { timeoutMs: 300 }), /Cannot click #covered: it is covered by <div#cover>/);
    assert.equal(await prop("#covered", "checked"), false);
    await assert.rejects(page.check("#btn"), /<button id="btn"> is not a checkbox, radio button or switch; use click\(\)/);
  });
});
