import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { GordianDaemon } from "../src/index.js";
import { GordianMcpBackend, type ControlClient, type ControlResponse } from "../src/mcp/backend.js";
import { McpServer, JsonRpcErrorCode } from "../src/mcp/server.js";
import { createGordianTools } from "../src/mcp/tools.js";

const REQUEST_TIMEOUT_MS = 60_000;
const MCP_MAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/mcp/main.js");
const EXPECTED_TOOLS = [
  "browser_open", "browser_snapshot", "browser_click", "browser_check", "browser_uncheck", "browser_fill", "browser_type", "browser_press",
  "browser_select", "browser_upload", "browser_wait_for", "browser_screenshot", "browser_eval", "tabs_list",
  "task_list", "task_finish", "task_handoff", "task_resume", "approvals_list", "approvals_resolve",
  "approvals_wait", "downloads_list", "profiles_list", "login_fill", "background_set"
];

interface RpcResponse {
  id: number | string | null;
  result?: { content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean } & Record<string, unknown>;
  error?: { code: number; message: string };
}

function callLine(id: number, name: string, args: Record<string, unknown> = {}): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
}

function textOf(res: RpcResponse | undefined): string {
  return res?.result?.content?.[0]?.text ?? "";
}

describe("MCP protocol", () => {
  const unusedControl: ControlClient = {
    request: async () => {
      throw new Error("control API is not used by protocol tests");
    }
  };
  const server = new McpServer({ name: "test", version: "0.0.0" }, createGordianTools(new GordianMcpBackend(undefined, unusedControl)));
  const send = async (message: unknown) => (await server.handleLine(JSON.stringify(message))) as RpcResponse | undefined;

  it("negotiates protocol versions", async () => {
    for (const version of ["2025-06-18", "2025-03-26"]) {
      const res = await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "t", version: "1" } } });
      assert.equal(res?.result?.protocolVersion, version);
    }
    const fallback = await send({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } });
    assert.equal(fallback?.result?.protocolVersion, "2025-06-18");
    assert.deepEqual((fallback?.result as { capabilities?: unknown }).capabilities, { tools: { listChanged: false } });
  });

  it("answers ping, ignores notifications and rejects malformed input", async () => {
    assert.deepEqual((await send({ jsonrpc: "2.0", id: 3, method: "ping" }))?.result, {});
    assert.equal(await send({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined);
    assert.equal((await server.handleLine("{not json"))?.error?.code, JsonRpcErrorCode.parseError);
    assert.equal((await send([{ jsonrpc: "2.0", id: 4, method: "ping" }]))?.error?.code, JsonRpcErrorCode.invalidRequest);
    assert.equal((await send({ id: 5, method: "ping" }))?.error?.code, JsonRpcErrorCode.invalidRequest);
    assert.equal((await send({ jsonrpc: "2.0", id: 6, method: "resources/list" }))?.error?.code, JsonRpcErrorCode.methodNotFound);
    assert.equal((await send({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} }))?.error?.code, JsonRpcErrorCode.invalidParams);
  });

  it("validates tool names and arguments", async () => {
    const unknown = await server.handleLine(callLine(8, "browser_fly"));
    assert.equal(unknown?.error?.code, JsonRpcErrorCode.invalidParams);
    const missing = await server.handleLine(callLine(9, "browser_click", {}));
    assert.match(missing?.error?.message ?? "", /missing required argument "target"/);
    const wrongType = await server.handleLine(callLine(10, "browser_upload", { target: "#f", files: "a.txt" }));
    assert.match(wrongType?.error?.message ?? "", /"files" must be of type array/);
    const badEnum = await server.handleLine(callLine(11, "approvals_resolve", { id: "a", decision: "maybe" }));
    assert.match(badEnum?.error?.message ?? "", /one of: allow, deny/);
  });

  it("lists every tool with a sane object schema", async () => {
    const res = await send({ jsonrpc: "2.0", id: 12, method: "tools/list" });
    const tools = (res?.result as { tools: Array<{ name: string; description: string; inputSchema: { type: string; properties: Record<string, unknown>; required?: string[] } }> }).tools;
    assert.deepEqual(tools.map((t) => t.name).sort(), [...EXPECTED_TOOLS].sort());
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, "object", tool.name);
      assert.ok(tool.description.length > 10, tool.name);
      for (const key of tool.inputSchema.required ?? []) {
        assert.ok(key in tool.inputSchema.properties, `${tool.name}.${key}`);
      }
    }
  });
});

describe("MCP approval and download tools (control API mocked)", () => {
  const calls: Array<{ method: string; endpoint: string; body: unknown }> = [];
  const routes: Record<string, ControlResponse<unknown>> = {
    "GET /v1/taskspaces/shop": { status: 200, body: { taskSpace: { spaceId: "ts_7", name: "shop" } } },
    "GET /v1/taskspaces/nope": { status: 404, body: { error: "TaskSpace not found: nope" } },
    "GET /v1/approvals?spaceId=ts_7": { status: 200, body: { approvals: [{ id: "ap_1", kind: "download", title: "Allow file download: a.zip" }] } },
    "POST /v1/approvals/ap_1/resolve": { status: 200, body: { approval: { id: "ap_1", decision: "allow" } } },
    "POST /v1/approvals/wait": { status: 408, body: { error: "timeout" } },
    "GET /v1/downloads": { status: 200, body: { downloads: [] } }
  };
  const fake: ControlClient = {
    async request<T>(method: string, endpoint: string, body?: unknown) {
      calls.push({ method, endpoint, body });
      return (routes[`${method} ${endpoint}`] ?? { status: 404, body: { error: "no route" } }) as ControlResponse<T>;
    }
  };
  const server = new McpServer({ name: "test", version: "0.0.0" }, createGordianTools(new GordianMcpBackend(undefined, fake)));
  const call = async (name: string, args: Record<string, unknown>) => (await server.handleLine(callLine(1, name, args))) as RpcResponse;

  it("lists, resolves and waits for approvals scoped to a task", async () => {
    assert.match(textOf(await call("approvals_list", { task: "shop" })), /Allow file download: a\.zip/);
    await call("approvals_resolve", { id: "ap_1", decision: "allow", promptText: "ok" });
    assert.deepEqual(calls.at(-1), {
      method: "POST",
      endpoint: "/v1/approvals/ap_1/resolve",
      body: { decision: "allow", by: "agent", promptText: "ok" }
    });
    const waited = await call("approvals_wait", { task: "shop", kind: "dialog", timeoutMs: 50 });
    assert.equal(waited.result?.isError, undefined);
    assert.match(textOf(waited), /No approval appeared within 50 ms/);
    assert.deepEqual(calls.at(-1)?.body, { timeoutMs: 50, spaceId: "ts_7", kind: "dialog" });
    assert.match(textOf(await call("downloads_list", {})), /"downloads"/);
  });

  it("reports unknown tasks as tool errors", async () => {
    const res = await call("approvals_list", { task: "nope" });
    assert.equal(res.result?.isError, true);
    assert.match(textOf(res), /No task named "nope"/);
  });
});

describe("gordian-mcp over stdio (real browser)", () => {
  let httpServer: http.Server;
  let baseUrl = "";
  let stateDir = "";
  let child: ChildProcessWithoutNullStreams;
  const pending = new Map<number, (res: RpcResponse) => void>();
  const strayStdout: string[] = [];
  let nextId = 100;

  const request = (method: string, params?: unknown): Promise<RpcResponse> => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), REQUEST_TIMEOUT_MS);
      pending.set(id, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) })}\n`);
    });
  };
  const tool = (name: string, args: Record<string, unknown> = {}) => request("tools/call", { name, arguments: args });

  before(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "gordian-mcp-e2e-"));
    httpServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>MCP Fixture</title></head><body>
        <label for="q">Query</label><input id="q" type="text" />
        <button id="go" onclick="document.getElementById('out').textContent = document.getElementById('q').value">Apply</button>
        <div id="out">idle</div>
        <input id="agree" type="checkbox" aria-label="Agree"><button id="plain">Plain</button></body></html>`);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");
    baseUrl = `http://127.0.0.1:${addr.port}/`;

    child = spawn(process.execPath, [MCP_MAIN, "--state-dir", stateDir, "--headless"], { stdio: "pipe" });
    child.stderr.on("data", (chunk: Buffer) => process.stderr.write(`[gordian-mcp] ${chunk.toString()}`));
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        const msg = JSON.parse(line) as RpcResponse;
        pending.get(msg.id as number)?.(msg);
        pending.delete(msg.id as number);
      } catch {
        strayStdout.push(line);
      }
    });
  });

  after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
    }
    const daemon = new GordianDaemon({ stateDir });
    if (await daemon.tryAttachExisting()) {
      await daemon.stop();
    }
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true });
  });

  it("drives a page end-to-end through tools/call", async () => {
    const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(init.result?.protocolVersion, "2025-06-18");
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const list = await request("tools/list");
    assert.equal((list.result?.tools as unknown[]).length, EXPECTED_TOOLS.length);

    const opened = await tool("browser_open", { url: baseUrl });
    assert.equal(opened.result?.isError, undefined, textOf(opened));
    assert.match(textOf(opened), /button "Apply"/);

    const snapshot = textOf(await tool("browser_snapshot"));
    const inputRef = snapshot.match(/(@e\d+) \[textbox/)?.[1];
    assert.ok(inputRef, `textbox ref in snapshot:\n${snapshot}`);
    assert.equal((await tool("browser_fill", { target: inputRef, text: "mcp-ok" })).result?.isError, undefined);
    assert.equal((await tool("browser_click", { target: "#go" })).result?.isError, undefined);
    assert.match(textOf(await tool("browser_wait_for", { text: "mcp-ok", timeoutMs: 5000 })), /mcp-ok/);
    assert.equal(textOf(await tool("browser_eval", { expression: "document.getElementById('out').textContent" })), '"mcp-ok"');

    const agreeRef = textOf(await tool("browser_snapshot")).match(/(@e\d+) \[checkbox "Agree"\]/)?.[1];
    assert.ok(agreeRef);
    assert.equal(textOf(await tool("browser_check", { target: agreeRef })), `Checked ${agreeRef}`);
    assert.equal(textOf(await tool("browser_eval", { expression: "document.getElementById('agree').checked" })), "true");
    assert.equal(textOf(await tool("browser_uncheck", { target: "#agree" })), "Unchecked #agree");
    assert.equal(textOf(await tool("browser_eval", { expression: "document.getElementById('agree').checked" })), "false");
    const wrong = await tool("browser_check", { target: "#plain" });
    assert.equal(wrong.result?.isError, true);
    assert.match(textOf(wrong), /is not a checkbox, radio button or switch/);

    const shot = await tool("browser_screenshot");
    const image = shot.result?.content?.[0];
    assert.equal(image?.type, "image");
    assert.equal(image?.mimeType, "image/png");
    assert.equal(Buffer.from(image?.data ?? "", "base64").subarray(1, 4).toString("ascii"), "PNG");

    assert.match(textOf(await tool("task_list")), /"name": "mcp"/);
    assert.match(textOf(await tool("tabs_list", { task: "mcp" })), /MCP Fixture/);
    assert.match(textOf(await tool("background_set", { runInBackground: true })), /"runInBackground": true/);
    assert.match(textOf(await tool("task_finish", { task: "mcp" })), /Finished task mcp/);
    const afterFinish = await tool("browser_snapshot");
    assert.equal(afterFinish.result?.isError, true);
    assert.match(textOf(afterFinish), /No open task "mcp"/);
  });

  it("returns JSON-RPC errors from the live server and keeps stdout protocol-only", async () => {
    assert.equal((await request("does/not/exist")).error?.code, JsonRpcErrorCode.methodNotFound);
    assert.equal((await tool("browser_click", {})).error?.code, JsonRpcErrorCode.invalidParams);
    assert.equal((await tool("nope")).error?.code, JsonRpcErrorCode.invalidParams);

    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    child.stdin.end();
    assert.equal(await exited, 0);
    assert.deepEqual(strayStdout, []);
  });
});
