import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { WebSocketCdpClient } from "../src/cdp/client.js";
import { runCli } from "../src/cli.js";
import { ControlApiError } from "../src/daemon/daemon.js";
import type { DownloadInfo, PendingApproval } from "../src/electron/contracts.js";
import { GordianPage, type PageControlBridge } from "../src/runtime/page.js";
import { waitForFileChooserApproval, waitForTabDownload } from "../src/runtime/page-bridge.js";

type Call = { method: string; endpoint: string; body: unknown };

function approval(id: string, kind: PendingApproval["kind"], detail: PendingApproval["detail"]): PendingApproval {
  return {
    id,
    kind,
    title: `${kind} request`,
    origin: "http://127.0.0.1",
    tabId: "tab_1",
    spaceId: "ts_1",
    profileId: "default",
    detail,
    createdAt: new Date(0).toISOString(),
    expiresAt: null
  };
}

/** Fake control API: `routes` maps "METHOD /path" (query stripped) to a handler. */
function fakeBridge(routes: Record<string, (body: unknown) => unknown>): { bridge: PageControlBridge; calls: Call[] } {
  const calls: Call[] = [];
  const daemon = {
    async controlRequest<T>(method: string, endpoint: string, body?: unknown): Promise<T> {
      calls.push({ method, endpoint, body });
      const handler = routes[`${method} ${endpoint.split("?")[0]}`];
      if (!handler) throw new ControlApiError(`Not found: ${method} ${endpoint}`, 404, method, endpoint);
      return handler(body) as T;
    }
  };
  return { bridge: { tabId: "tab_1", daemon: daemon as PageControlBridge["daemon"] }, calls };
}

describe("page bridge to the app's approvals and downloads", () => {
  let dir = "";
  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "gordian-bridge-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("waitForDownload ignores older downloads, approves the held one and waits for completion", async () => {
    const download = (state: DownloadInfo["state"]): DownloadInfo => ({
      id: "dl_2",
      url: "http://127.0.0.1/file.zip",
      fileName: "file.zip",
      savePath: path.join(dir, "file.zip"),
      state,
      receivedBytes: 0,
      totalBytes: 0,
      tabId: "tab_1",
      spaceId: "ts_1",
      profileId: "default",
      startedAt: new Date(0).toISOString(),
      endedAt: null
    });
    const old = { ...download("completed"), id: "dl_1" };
    let phase: "before" | "held" | "done" = "before";
    const { bridge, calls } = fakeBridge({
      "GET /v1/downloads": () => ({
        downloads: phase === "before" ? [old] : [old, download(phase === "held" ? "pending-approval" : "completed")]
      }),
      "GET /v1/approvals": () => ({ approvals: phase === "held" ? [approval("ap_dl", "download", { fileName: "file.zip" })] : [] }),
      "POST /v1/approvals/ap_dl/resolve": () => {
        phase = "done";
        return {};
      }
    });
    const saveAs = path.join(dir, "out.zip");
    const result = await waitForTabDownload(bridge, async () => {
      phase = "held";
    }, { timeoutMs: 3_000, saveAs });
    assert.equal(result.id, "dl_2");
    assert.equal(result.state, "completed");
    const resolveCall = calls.find((c) => c.endpoint === "/v1/approvals/ap_dl/resolve");
    assert.deepEqual(resolveCall?.body, { decision: "allow", savePath: saveAs, by: "agent" });
    assert.ok(calls.every((c) => !c.endpoint.startsWith("/v1/downloads") || c.endpoint.endsWith("?tabId=tab_1")));
  });

  it("waitForFileChooser answers the chooser approval with validated absolute paths", async () => {
    const file = path.join(dir, "upload.txt");
    await writeFile(file, "x");
    const { bridge, calls } = fakeBridge({
      "POST /v1/approvals/wait": () => ({ approval: approval("ap_fc", "file-chooser", { multiple: true }) }),
      "POST /v1/approvals/ap_fc/resolve": () => ({})
    });
    const chooser = await waitForFileChooserApproval(bridge, 1_000);
    assert.equal(chooser.mode, "selectMultiple");
    await assert.rejects(chooser.setFiles(path.join(dir, "missing.txt")), /File not found/);
    await chooser.setFiles(file);
    assert.deepEqual(calls.at(-1)?.body, { decision: "allow", files: [file], by: "agent" });
    assert.deepEqual(calls[0]?.body, { tabId: "tab_1", kind: "file-chooser", timeoutMs: 1_000 });
  });

  it("acceptDialog falls back to the tab's pending dialog approval", async () => {
    const { bridge, calls } = fakeBridge({
      "GET /v1/approvals": () => ({ approvals: [approval("ap_d", "dialog", { type: "prompt", message: "Name?" })] }),
      "POST /v1/approvals/ap_d/resolve": () => ({})
    });
    const cdp = { isConnected: true, generation: 1, on() {}, off() {} } as unknown as WebSocketCdpClient;
    const page = new GordianPage({ cdp, sessionId: "s", targetId: "t", browserContextId: "persist:default", label: "p1", bridge });
    await page.acceptDialog("Ada");
    assert.deepEqual(calls.at(-1)?.body, { decision: "allow", promptText: "Ada", by: "agent" });
  });
});

describe("gordian dialog accept|dismiss", () => {
  const realFetch = globalThis.fetch;
  let stateDir = "";
  const posted: Array<{ path: string; body: unknown }> = [];

  before(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "gordian-cli-dialog-"));
    await writeFile(
      path.join(stateDir, "desktop.json"),
      JSON.stringify({ pid: process.pid, controlUrl: "http://127.0.0.1:9", webSocketDebuggerUrl: "ws://127.0.0.1:9/x" })
    );
    await writeFile(
      path.join(stateDir, "cli-tasks.json"),
      JSON.stringify({
        activeTask: "t1",
        tasks: { t1: { spaceId: "ts_1", profileId: "default", browserContextId: "persist:default", activeTabId: "tab_5", activeTargetId: "T5", tabs: [] } }
      })
    );
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/health") return Response.json({ ok: true, pid: process.pid });
      if (url.pathname === "/v1/approvals") {
        assert.equal(url.searchParams.get("tabId"), "tab_5");
        return Response.json({ approvals: [approval("ap_d", "dialog", { type: "alert", message: "hi" })] });
      }
      posted.push({ path: url.pathname, body: JSON.parse(String(init?.body ?? "{}")) });
      return Response.json({});
    }) as typeof fetch;
  });

  after(async () => {
    globalThis.fetch = realFetch;
    await rm(stateDir, { recursive: true, force: true });
  });

  it("resolves the pending dialog approval of the task's tab without opening CDP", async () => {
    assert.equal(await runCli(["dialog", "accept", "yo", "--state-dir", stateDir]), 0);
    assert.deepEqual(posted.at(-1), {
      path: "/v1/approvals/ap_d/resolve",
      body: { decision: "allow", promptText: "yo", by: "agent" }
    });
    assert.equal(await runCli(["dialog", "dismiss", "--state-dir", stateDir]), 0);
    assert.deepEqual(posted.at(-1)?.body, { decision: "deny", by: "agent" });
  });
});
