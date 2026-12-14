import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { WebSocketCdpClient } from "../cdp/client.js";
import type { DesktopStateRecord } from "../electron/types.js";
import {
  buildElectronLaunchArgs,
  resolveElectronLaunchPlan,
  type DaemonEndpoint,
  type ElectronLaunchTarget,
  type GordianRuntimeChannel
} from "./types.js";

export interface DaemonStateRecord extends DaemonEndpoint {
  executablePath: string;
  headless: boolean;
  channel: GordianRuntimeChannel;
  startedAt: string;
  controlUrl: string;
  controlPort: number;
  cdpPort: number;
  engine: "electron";
}

export interface GordianDaemonOptions {
  /** Base state directory for desktop.json, daemon.json & electron-data (default: ~/.gordian). */
  stateDir?: string;
  /** Optional explicit userDataDir (defaults to <stateDir>/electron-data). */
  userDataDir?: string;
  /** Explicit Gordian.app or Electron binary path. */
  executablePath?: string;
  /** Explicit Electron main entry path when launching raw Electron binary. */
  electronMainEntry?: string;
  /** Hide desktop window for automated test runs (default: false). */
  headless?: boolean;
  /** Remote debugging port (0 allocates a free localhost port). */
  remoteDebuggingPort?: number;
  /** HTTP control API port (0 allocates a free localhost port). */
  controlPort?: number;
  /** Extra Electron launch flags. */
  extraArgs?: readonly string[];
  /** Startup timeout in ms (default: 20000). */
  startupTimeoutMs?: number;
  /** Detach Electron process so desktop app outlives short-lived CLI calls (default: false). */
  detached?: boolean;
}

export function getDefaultStateDir(): string {
  return process.env.GORDIAN_STATE_DIR ?? path.join(os.homedir(), ".gordian");
}

export function findInstalledElectronTarget(
  candidates: readonly ElectronLaunchTarget[]
): ElectronLaunchTarget | undefined {
  for (const candidate of candidates) {
    if (!existsSync(candidate.executablePath)) {
      continue;
    }
    if (!candidate.isPackagedApp && candidate.electronMainEntry && !existsSync(candidate.electronMainEntry)) {
      continue;
    }
    return candidate;
  }
  return undefined;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to allocate free TCP port")));
        return;
      }
      const port = addr.port;
      server.close(() => resolve(port));
    });
  });
}

function buildCleanElectronEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Never inherit ELECTRON_RUN_AS_NODE; otherwise Electron starts as plain Node instead of Chromium.
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

/**
 * Manages connection and lifecycle for the Gordian Electron desktop browser.
 * Attaches to an already-running Gordian.app instance or spawns Gordian's built-in
 * Electron/Chromium engine — never launches external Google Chrome.
 */
export class GordianDaemon {
  readonly stateDir: string;
  readonly stateFilePath: string;
  readonly desktopFilePath: string;
  private options: GordianDaemonOptions;
  private childProcess: ChildProcess | undefined;
  private state: DaemonStateRecord | undefined;
  private browserClient: WebSocketCdpClient | undefined;

  constructor(options: GordianDaemonOptions = {}) {
    this.stateDir = options.stateDir ?? getDefaultStateDir();
    this.stateFilePath = path.join(this.stateDir, "daemon.json");
    this.desktopFilePath = path.join(this.stateDir, "desktop.json");
    this.options = { ...options };
  }

  get currentState(): DaemonStateRecord | undefined {
    return this.state;
  }

  async start(): Promise<DaemonStateRecord> {
    if (this.state && isProcessAlive(this.state.pid)) {
      return this.state;
    }

    const existing = await this.tryAttachExisting();
    if (existing) {
      return existing;
    }

    return this.spawnElectronBrowser();
  }

  async getClient(): Promise<WebSocketCdpClient> {
    const state = await this.start();
    if (this.browserClient?.isConnected) {
      return this.browserClient;
    }
    this.browserClient = new WebSocketCdpClient(state.webSocketDebuggerUrl);
    await this.browserClient.connect();
    return this.browserClient;
  }

  async controlRequest<TResult = unknown>(
    method: "GET" | "POST" | "DELETE",
    endpoint: string,
    body?: unknown
  ): Promise<TResult> {
    const state = await this.start();
    const url = new URL(endpoint, state.controlUrl).href;
    const init: RequestInit = {
      method,
      headers: { "content-type": "application/json" }
    };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }
    const res = await fetch(url, init);
    const text = await res.text();
    let parsed: unknown = {};
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }
    if (!res.ok) {
      const msg =
        typeof (parsed as { error?: unknown })?.error === "string"
          ? (parsed as { error: string }).error
          : `Control API ${method} ${endpoint} failed with HTTP ${res.status}`;
      throw new Error(msg);
    }
    return parsed as TResult;
  }

  async setHeadless(headless: boolean): Promise<DaemonStateRecord> {
    if (!this.state) {
      await this.tryAttachExisting();
    }
    if (this.state && this.state.headless === headless && isProcessAlive(this.state.pid)) {
      return this.state;
    }
    await this.stop();
    this.options = { ...this.options, headless };
    return this.spawnElectronBrowser();
  }

  async stop(): Promise<void> {
    const child = this.childProcess;
    const pid = child?.pid ?? this.state?.pid;
    const controlUrl = this.state?.controlUrl;

    if (this.browserClient) {
      await this.browserClient.close().catch(() => undefined);
      this.browserClient = undefined;
    }

    if (controlUrl) {
      await fetch(`${controlUrl}/v1/app/quit`, { method: "POST" }).catch(() => undefined);
    }

    if (pid !== undefined && isProcessAlive(pid)) {
      const graceDeadline = Date.now() + 3000;
      while (Date.now() < graceDeadline && isProcessAlive(pid)) {
        await new Promise((r) => setTimeout(r, 40));
      }
    }

    if (pid !== undefined && isProcessAlive(pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already exited.
      }
      const termDeadline = Date.now() + 3000;
      while (Date.now() < termDeadline && isProcessAlive(pid)) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (isProcessAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }

    this.childProcess = undefined;
    this.state = undefined;
    await rm(this.desktopFilePath, { force: true }).catch(() => undefined);
    await rm(this.stateFilePath, { force: true }).catch(() => undefined);
  }

  async tryAttachExisting(): Promise<DaemonStateRecord | undefined> {
    const candidatePath = existsSync(this.desktopFilePath)
      ? this.desktopFilePath
      : existsSync(this.stateFilePath)
        ? this.stateFilePath
        : undefined;

    if (!candidatePath) {
      return undefined;
    }

    try {
      const raw = await readFile(candidatePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<DesktopStateRecord & DaemonStateRecord>;
      if (
        !parsed.pid ||
        !parsed.controlUrl ||
        !parsed.webSocketDebuggerUrl ||
        !isProcessAlive(parsed.pid)
      ) {
        await rm(candidatePath, { force: true }).catch(() => undefined);
        return undefined;
      }

      const healthRes = await fetch(`${parsed.controlUrl}/v1/health`, {
        signal: AbortSignal.timeout(2500)
      });
      if (!healthRes.ok) {
        return undefined;
      }

      const record: DaemonStateRecord = {
        pid: parsed.pid,
        webSocketDebuggerUrl: parsed.webSocketDebuggerUrl,
        userDataDir: parsed.userDataDir ?? path.join(this.stateDir, "electron-data"),
        executablePath: parsed.executablePath ?? "",
        headless: Boolean(parsed.headless),
        channel: "electron-builtin",
        startedAt: parsed.startedAt ?? new Date().toISOString(),
        controlUrl: parsed.controlUrl,
        controlPort: parsed.controlPort ?? Number(new URL(parsed.controlUrl).port),
        cdpPort: parsed.cdpPort ?? 0,
        engine: "electron"
      };

      this.state = record;
      return record;
    } catch {
      return undefined;
    }
  }

  private async spawnElectronBrowser(): Promise<DaemonStateRecord> {
    await mkdir(this.stateDir, { recursive: true });
    await rm(this.desktopFilePath, { force: true }).catch(() => undefined);
    await rm(this.stateFilePath, { force: true }).catch(() => undefined);

    const cdpPort =
      this.options.remoteDebuggingPort && this.options.remoteDebuggingPort > 0
        ? this.options.remoteDebuggingPort
        : await allocateFreePort();

    const plan = resolveElectronLaunchPlan({
      stateDir: this.stateDir,
      remoteDebuggingPort: cdpPort,
      controlPort: this.options.controlPort ?? 0,
      headless: this.options.headless ?? false,
      ...(this.options.executablePath !== undefined
        ? { executablePath: this.options.executablePath }
        : {}),
      ...(this.options.electronMainEntry !== undefined
        ? { electronMainEntry: this.options.electronMainEntry }
        : {}),
      ...(this.options.extraArgs !== undefined ? { extraArgs: this.options.extraArgs } : {})
    });

    const target = findInstalledElectronTarget(plan.executableCandidates);
    if (!target) {
      throw new Error(
        `No Gordian Electron binary found. Checked: ${plan.executableCandidates
          .map((c) => c.executablePath)
          .join(", ")}. Run \`npm run build\` or package Gordian.app first.`
      );
    }

    const args = buildElectronLaunchArgs(
      {
        stateDir: this.stateDir,
        remoteDebuggingPort: cdpPort,
        controlPort: this.options.controlPort ?? 0,
        headless: this.options.headless ?? false,
        ...(this.options.electronMainEntry !== undefined
          ? { electronMainEntry: this.options.electronMainEntry }
          : {}),
        ...(this.options.extraArgs !== undefined ? { extraArgs: this.options.extraArgs } : {})
      },
      target,
      cdpPort
    );

    const spawnStartedAtMs = Date.now();
    const detached = this.options.detached ?? false;
    const logPath = path.join(this.stateDir, "electron.log");
    const logFd = openSync(logPath, "w");

    const child = spawn(target.executablePath, args, {
      stdio: ["ignore", logFd, logFd],
      detached,
      env: buildCleanElectronEnv()
    });
    closeSync(logFd);

    if (detached) {
      child.unref();
    }
    this.childProcess = child;

    const timeoutMs = this.options.startupTimeoutMs ?? 20_000;
    const record = await this.waitForDesktopReady(child, spawnStartedAtMs, timeoutMs, logPath);
    this.state = record;

    this.browserClient = new WebSocketCdpClient(record.webSocketDebuggerUrl);
    await this.browserClient.connect();
    return record;
  }

  private async waitForDesktopReady(
    child: ChildProcess,
    spawnStartedAtMs: number,
    timeoutMs: number,
    logPath: string
  ): Promise<DaemonStateRecord> {
    const deadline = Date.now() + timeoutMs;
    let exitedCode: number | null = null;
    let exitedSignal: NodeJS.Signals | null = null;
    let hasExited = false;

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      hasExited = true;
      exitedCode = code;
      exitedSignal = signal;
    };
    child.once("exit", onExit);

    try {
      while (Date.now() < deadline) {
        if (hasExited) {
          const logTail = existsSync(logPath)
            ? (await readFile(logPath, "utf8").catch(() => "")).slice(-500)
            : "";
          throw new Error(
            `Gordian Electron exited before ready (code=${exitedCode}, signal=${exitedSignal}): ${logTail}`
          );
        }

        if (existsSync(this.desktopFilePath)) {
          try {
            const info = await stat(this.desktopFilePath);
            if (info.mtimeMs + 100 >= spawnStartedAtMs) {
              const attached = await this.tryAttachExisting();
              if (attached) {
                return attached;
              }
            }
          } catch {
            // Retry until write completes.
          }
        }

        await new Promise((r) => setTimeout(r, 60));
      }

      const logTail = existsSync(logPath)
        ? (await readFile(logPath, "utf8").catch(() => "")).slice(-500)
        : "";
      throw new Error(`Timed out (${timeoutMs}ms) waiting for Gordian Electron to start. Log: ${logTail}`);
    } finally {
      child.off("exit", onExit);
    }
  }
}

export function extractMacOsAppBundle(executablePath: string): string | undefined {
  const match = executablePath.match(/^(.*\.app)\/Contents\/MacOS\/[^/]+$/);
  return match?.[1];
}
