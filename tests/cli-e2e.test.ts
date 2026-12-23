import { execFile } from "node:child_process";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const SHORT_TIMEOUT_MS = 1_500;
/** Generous ceiling proving the timed-out command did not hang on the stuck page. */
const TIMEOUT_CEILING_MS = 15_000;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

describe("gordian CLI end-to-end (headless app, separate processes per command)", () => {
  let stateDir = "";
  let baseUrl = "";
  let server: http.Server;
  const sockets = new Set<Socket>();

  const cli = (...args: string[]): Promise<CliResult> =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        [CLI_PATH, ...args, "--state-dir", stateDir],
        { encoding: "utf8", timeout: 60_000 },
        (err, stdout, stderr) => {
          const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
          resolve({ code, stdout, stderr });
        }
      );
    });

  before(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "gordian-cli-e2e-"));
    server = http.createServer((req, res) => {
      if (req.url === "/hang") {
        // Commit the navigation but never finish loading.
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.write("<!doctype html><title>Stuck</title><p>loading");
        return;
      }
      if (req.url === "/form") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end('<!doctype html><title>Form</title><input id="agree" type="checkbox"><button id="btn">Go</button>');
        return;
      }
      const title = req.url === "/two" ? "Page Two" : "Round One";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>${title}</title></head><body>${title}</body></html>`);
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const started = await cli("app", "start", "--headless");
    assert.equal(started.code, 0, started.stderr);
  });

  after(async () => {
    const stopped = await cli("app", "stop");
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true });
    assert.equal(stopped.code, 0, stopped.stderr);
  });

  it("fails fast with a clear message when a page never finishes loading", async () => {
    const startedAt = Date.now();
    const res = await cli("open", `${baseUrl}/hang`, "--task", "slow", "--timeout", String(SHORT_TIMEOUT_MS));
    assert.equal(res.code, 1);
    assert.match(res.stderr, /Timed out after 1500ms loading/);
    assert.ok(Date.now() - startedAt < TIMEOUT_CEILING_MS, "command must not hang");
  });

  it("keeps task spaces and page labels across run rounds until finish()", async () => {
    const round1 = await cli(
      "run",
      "-e",
      `const t = await createTaskSpace("round-space");
       await t.page("p1").goto(${JSON.stringify(`${baseUrl}/`)});
       await t.newPage(${JSON.stringify(`${baseUrl}/two`)});`
    );
    assert.equal(round1.code, 0, round1.stderr);
    assert.equal(round1.stdout.trim().split("\n").at(-1), '[ "round-space" ready: p1 "Round One", p2 "Page Two" ]');

    const round2 = await cli(
      "run",
      "-e",
      `const t = await useTaskSpace("round-space");
       console.log("URL=" + (await t.page("p1").url()));
       console.log("TITLE2=" + (await t.page("p2").title()));
       console.log("SPACES=" + (await listTaskSpaces()).map((s) => s.name).join(","));`
    );
    assert.equal(round2.code, 0, round2.stderr);
    assert.match(round2.stdout, new RegExp(`URL=${baseUrl}/\\n`));
    assert.match(round2.stdout, /TITLE2=Page Two/);
    assert.match(round2.stdout, /SPACES=.*round-space/);

    const round3 = await cli("run", "-e", `await (await useTaskSpace("round-space")).finish();`);
    assert.equal(round3.code, 0, round3.stderr);
    assert.match(round3.stdout, /\[ "round-space" closed \]/);

    const listed = await cli("task", "list");
    assert.equal(listed.code, 0, listed.stderr);
    const { taskSpaces } = JSON.parse(listed.stdout) as { taskSpaces: Array<{ name: string }> };
    assert.equal(taskSpaces.some((s) => s.name === "round-space"), false);
  });

  it("exits non-zero with the script's message when a round fails", async () => {
    const thrown = await cli("run", "-e", `throw new Error("boom-42");`);
    assert.equal(thrown.code, 1);
    assert.match(thrown.stderr, /boom-42/);

    const missing = await cli("run", "-e", `await useTaskSpace("never-created");`);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /Task space not found: never-created/);
  });

  it("checks and unchecks a checkbox, and explains a wrong target", async () => {
    const opened = await cli("open", `${baseUrl}/form`, "--task", "forms");
    assert.equal(opened.code, 0, opened.stderr);
    const ref = opened.stdout.match(/(@e\d+) \[checkbox/)?.[1];
    assert.ok(ref, opened.stdout);
    const isChecked = async (): Promise<string> =>
      (await cli("eval", "document.getElementById('agree').checked", "--task", "forms")).stdout.trim();

    const checked = await cli("check", ref, "--task", "forms");
    assert.equal(checked.code, 0, checked.stderr);
    assert.equal(checked.stdout.trim(), `checked ${ref}`);
    assert.equal(await isChecked(), "true");
    assert.equal((await cli("check", "#agree", "--task", "forms")).code, 0, "already checked is a no-op");

    assert.equal((await cli("uncheck", "#agree", "--task", "forms")).code, 0);
    assert.equal(await isChecked(), "false");

    const wrong = await cli("check", "#btn", "--task", "forms");
    assert.equal(wrong.code, 1);
    assert.match(wrong.stderr, /<button id="btn"> is not a checkbox, radio button or switch; use click\(\)/);
    const filled = await cli("fill", "#agree", "x", "--task", "forms");
    assert.equal(filled.code, 1);
    assert.match(filled.stderr, /is a checkbox; use check\(\) or uncheck\(\)/);
  });

  it("deletes profiles and refuses unknown or default ones", async () => {
    assert.equal((await cli("profile", "create", "scratch")).code, 0);

    const deleted = await cli("profile", "delete", "scratch");
    assert.equal(deleted.code, 0, deleted.stderr);
    const body = JSON.parse(deleted.stdout) as { deleted: string; profiles: string[] };
    assert.equal(body.deleted, "scratch");
    assert.equal(body.profiles.includes("scratch"), false);

    const again = await cli("profile", "delete", "scratch");
    assert.equal(again.code, 1);
    assert.match(again.stderr, /Profile not found: scratch/);

    const protectedDefault = await cli("profile", "delete", "default");
    assert.equal(protectedDefault.code, 1);
    assert.match(protectedDefault.stderr, /cannot be deleted/);
  });
});
