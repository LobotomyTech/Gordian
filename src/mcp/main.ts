#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { getDefaultStateDir } from "../daemon/daemon.js";
import { GordianRuntime } from "../runtime/gordian.js";
import { GordianMcpBackend, createDaemonControlClient } from "./backend.js";
import { McpServer } from "./server.js";
import { createGordianTools } from "./tools.js";

const SERVER_NAME = "gordian";
const INSTRUCTIONS =
  "Drive the Gordian browser. Start with browser_open, read refs from its snapshot, then click/fill by ref. " +
  "Requests that need a decision (downloads, permission prompts, dialogs, file choosers) never block silently: " +
  "check approvals_list or approvals_wait and answer with approvals_resolve. Use task_handoff for CAPTCHAs or codes a person must enter.";

function readPackageVersion(): string {
  const pkgUrl = new URL("../../../package.json", import.meta.url);
  try {
    return (JSON.parse(readFileSync(pkgUrl, "utf8")) as { version?: string }).version ?? "0.0.0";
  } catch (err) {
    console.error(`[gordian-mcp] Could not read version from ${pkgUrl.href}:`, err);
    return "0.0.0";
  }
}

async function main(): Promise<void> {
  // stdout carries protocol frames only; route any library logging to stderr.
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;

  const { values } = parseArgs({
    options: {
      "state-dir": { type: "string" },
      headless: { type: "boolean", default: false }
    }
  });

  const runtime = new GordianRuntime({
    daemon: {
      stateDir: values["state-dir"] ?? getDefaultStateDir(),
      headless: values.headless === true,
      // The browser outlives this server so tasks and logins survive client restarts.
      detached: true
    }
  });
  const backend = new GordianMcpBackend(runtime, createDaemonControlClient(runtime.daemon));
  const server = new McpServer(
    { name: SERVER_NAME, version: readPackageVersion(), instructions: INSTRUCTIONS },
    createGordianTools(backend)
  );
  await server.serveStdio();
  // Pipes are asynchronous on macOS: flush pending frames before exiting.
  await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
  // The CDP socket would keep the event loop alive after the client disconnects.
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error("[gordian-mcp] Fatal:", err);
  process.exit(1);
});
