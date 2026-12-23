import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { CliUsageError, parseCliInvocation } from "../src/cli-args.js";
import { runCli, EXIT_USAGE } from "../src/cli.js";
import { GordianDaemon } from "../src/daemon/daemon.js";

describe("CLI argument parsing", () => {
  it("resolves aliases, keeps flags anywhere and shields negative numbers", () => {
    const inv = parseCliInvocation(["--state-dir", "/tmp/x", "daemon", "status"]);
    assert.equal(inv.command, "app");
    assert.deepEqual(inv.positionals, ["status"]);
    assert.equal(inv.values["state-dir"], "/tmp/x");

    const scroll = parseCliInvocation(["scroll", "0", "-200", "--task", "t1"]);
    assert.deepEqual(scroll.positionals, ["0", "-200"]);
    assert.equal(scroll.values.task, "t1");

    const run = parseCliInvocation(["run", "-e", "console.log(1)"]);
    assert.equal(run.values.eval, "console.log(1)");
  });

  it("rejects unknown commands, subcommands, flags and bad arity", () => {
    const cases: string[][] = [
      ["bogus"],
      ["click", "--nope", "x"],
      ["tab"],
      ["tab", "frob"],
      ["fill", "only-one"],
      ["profile", "delete"],
      ["policy", "set", "download"],
      ["url", "extra"],
      ["check"],
      ["uncheck", "a", "b"]
    ];
    for (const argv of cases) {
      assert.throws(() => parseCliInvocation(argv), CliUsageError, argv.join(" "));
    }
  });

  it("returns exit code 2 for usage errors and 0 for help", async () => {
    assert.equal(await runCli(["bogus"]), EXIT_USAGE);
    assert.equal(await runCli(["open"]), EXIT_USAGE);
    assert.equal(await runCli(["url", "--timeout", "soon"]), EXIT_USAGE);
    assert.equal(await runCli(["approvals", "--help"]), 0);
  });
});

/**
 * Commands whose routes live in other modules: assert the exact request the CLI sends by
 * pointing the daemon at a fake app record and intercepting fetch.
 */
describe("CLI control API requests", () => {
  const FAKE_URL = "http://127.0.0.1:9";
  let stateDir = "";
  const realFetch = globalThis.fetch;
  let calls: Array<{ method: string; path: string; body: unknown }> = [];
  let reply: (method: string, pathname: string) => { status: number; body: unknown } = () => ({
    status: 200,
    body: {}
  });

  before(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "gordian-cli-args-"));
    await writeFile(
      path.join(stateDir, "desktop.json"),
      JSON.stringify({ pid: process.pid, controlUrl: FAKE_URL, webSocketDebuggerUrl: "ws://127.0.0.1:9/x" })
    );
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (url.pathname === "/v1/health") {
        return Response.json({ ok: true, pid: process.pid });
      }
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: url.pathname + url.search, body });
      const out = reply(method, url.pathname);
      return Response.json(out.body, { status: out.status });
    }) as typeof fetch;
  });

  after(async () => {
    globalThis.fetch = realFetch;
    await rm(stateDir, { recursive: true, force: true });
  });

  const cli = async (...argv: string[]): Promise<number> => {
    calls = [];
    return runCli([...argv, "--state-dir", stateDir]);
  };

  it("approvals allow/deny/wait build resolve and long-poll requests", async () => {
    assert.equal(await cli("approvals", "allow", "ap_1", "--text", "hi", "--files", "a.txt,b.txt"), 0);
    assert.deepEqual(calls.at(0), {
      method: "POST",
      path: "/v1/approvals/ap_1/resolve",
      body: { decision: "allow", by: "agent", promptText: "hi", files: [path.resolve("a.txt"), path.resolve("b.txt")] }
    });

    assert.equal(await cli("approvals", "deny", "ap_2"), 0);
    assert.deepEqual(calls.at(0)?.body, { decision: "deny", by: "agent" });

    assert.equal(await cli("approvals", "wait", "--kind", "download", "--timeout", "1200"), 0);
    assert.deepEqual(calls.at(0), {
      method: "POST",
      path: "/v1/approvals/wait",
      body: { kind: "download", timeoutMs: 1200 }
    });

    reply = (_m, p) => (p === "/v1/approvals/wait" ? { status: 408, body: { error: "timeout" } } : { status: 200, body: {} });
    await assert.rejects(cli("approvals", "wait", "--timeout", "50"), /Nothing needed a decision within 50ms/);
    reply = () => ({ status: 200, body: {} });
  });

  it("policy set merges into the current per-audience table", async () => {
    const agent = { download: "ask", dialog: "ask" };
    reply = (m) => (m === "GET" ? { status: 200, body: { agent, human: agent, timeoutMs: 0 } } : { status: 200, body: {} });
    assert.equal(await cli("policy", "set", "download", "allow", "--for", "agent"), 0);
    assert.deepEqual(calls.at(1), {
      method: "POST",
      path: "/v1/policy",
      body: { agent: { download: "allow", dialog: "ask" } }
    });
    assert.equal(await cli("policy", "set", "warp", "allow"), EXIT_USAGE);
    reply = () => ({ status: 200, body: {} });
  });

  it("profile import/logins/delete, downloads, background and login fill hit their routes", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "gordian-src-"));
    try {
      assert.equal(await cli("profile", "import", "--source", sourceDir, "--new", "Work", "--items", "cookies,passwords"), 0);
      assert.deepEqual(calls.at(0), {
        method: "POST",
        path: "/v1/import",
        body: { sourceDir, items: ["cookies", "passwords"], newProfileName: "Work" }
      });
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
    assert.equal(await cli("profile", "import", "--source", "x", "--to", "a", "--new", "b"), EXIT_USAGE);

    assert.equal(await cli("profile", "logins", "work", "--origin", "https://example.com"), 0);
    assert.equal(calls.at(0)?.path, "/v1/profiles/work/logins?origin=https%3A%2F%2Fexample.com");

    reply = () => ({ status: 200, body: { activeProfileId: "default", profiles: [{ id: "default" }] } });
    assert.equal(await cli("profile", "delete", "work"), 0);
    assert.deepEqual(calls.at(0), { method: "DELETE", path: "/v1/profiles/work", body: undefined });

    assert.equal(await cli("downloads", "list", "--tab", "tab_3"), 0);
    assert.equal(calls.at(0)?.path, "/v1/downloads?tabId=tab_3");

    assert.equal(await cli("background", "on"), 0);
    assert.deepEqual(calls.at(0), { method: "POST", path: "/v1/background", body: { runInBackground: true } });

    reply = () => ({ status: 200, body: { activeTabId: "tab_9" } });
    assert.equal(await cli("login", "fill", "--username", "ana"), 0);
    assert.deepEqual(calls.at(-1), { method: "POST", path: "/v1/tabs/tab_9/fill-login", body: { username: "ana" } });
    reply = () => ({ status: 200, body: {} });
  });
});

describe("daemon state recovery", () => {
  it("drops records of dead or foreign processes and reports an unresponsive app", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gordian-stale-"));
    const desktopFile = path.join(dir, "desktop.json");
    const record = (pid: number, controlUrl: string) =>
      writeFile(desktopFile, JSON.stringify({ pid, controlUrl, webSocketDebuggerUrl: "ws://127.0.0.1:9/x" }));
    // Accepts connections but never answers, like a wedged app.
    const silent = net.createServer(() => undefined);
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", () => resolve()));
    const port = (silent.address() as net.AddressInfo).port;
    try {
      const daemon = new GordianDaemon({ stateDir: dir });
      const DEAD_PID = 2 ** 22 + 7;
      await record(DEAD_PID, "http://127.0.0.1:9");
      assert.equal(await daemon.tryAttachExisting(), undefined);
      assert.equal(existsSync(desktopFile), false);

      await record(process.pid, "http://127.0.0.1:9"); // live pid, nothing listening
      assert.equal(await daemon.tryAttachExisting(), undefined);
      assert.equal(existsSync(desktopFile), false);

      await record(process.pid, `http://127.0.0.1:${port}`);
      await assert.rejects(daemon.tryAttachExisting(), /is not responding/);
      assert.ok(await daemon.tryAttachExisting({ allowUnresponsive: true }));
    } finally {
      silent.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
