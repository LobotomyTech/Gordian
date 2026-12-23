import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { WebSocketCdpClient } from "../cdp/client.js";
import type { DesktopStateRecord } from "../electron/types.js";
import {
  DEFAULT_CONTROL_TIMEOUT_MS,
  DEFAULT_DAEMON_START_TIMEOUT_MS,
  HEALTH_PROBE_TIMEOUT_MS,
  resolveTimeoutMs,
  warn
} from "../runtime/timeouts.js";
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
  /** Budget for each control API request and CDP command (default: GORDIAN_TIMEOUT_MS or 15000). */
  requestTimeoutMs?: number;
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

/** Grace period for the app to exit after a quit request, before SIGTERM. */
const QUIT_GRACE_MS = 3_000;
const TERM_GRACE_MS = 3_000;
const EXIT_POLL_MS = 50;
const READY_POLL_MS = 60;
const OPEN_COMMAND = "/usr/bin/open";
const PGREP_COMMAND = "/usr/bin/pgrep";
const LOG_TAIL_CHARS = 800;
/** Slack added to the server-side wait of long-poll routes before the client gives up. */
const LONG_POLL_SLACK_MS = 5_000;

export class ControlApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly method: string,
    readonly endpoint: string
  ) {
    super(message);
    this.name = "ControlApiError";
  }
}

export interface ControlRequestOptions {
  /** Overrides the per-request budget, e.g. for long-poll routes. */
  timeoutMs?: number;
  /** Server-side wait the request asks for; the client budget is extended by it. */
  longPollMs?: number;
  /** Cancels the request early (e.g. a long-poll that lost a race). */
  signal?: AbortSignal;
}

async function readLogTail(logPath: string): Promise<string> {
  if (!existsSync(logPath)) {
    return "(no log written)";
  }
  try {
    return (await readFile(logPath, "utf8")).slice(-LOG_TAIL_CHARS);
  } catch (err) {
    return `(log unreadable: ${err instanceof Error ? err.message : String(err)})`;
  }
}

async function removeStateFile(filePath: string): Promise<void> {
  try {
    await rm(filePath, { force: true });
  } catch (err) {
    warn(`Could not remove stale state file ${filePath}`, err);
  }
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

  get requestTimeoutMs(): number {
    return resolveTimeoutMs(this.options.requestTimeoutMs, DEFAULT_CONTROL_TIMEOUT_MS);
  }

  async getClient(): Promise<WebSocketCdpClient> {
    const state = await this.start();
    if (this.browserClient?.isConnected) {
      return this.browserClient;
    }
    this.browserClient = this.createCdpClient(state.webSocketDebuggerUrl);
    await this.browserClient.connect();
    return this.browserClient;
  }

  /** Closes this process's CDP connection without stopping the desktop app. */
  async disconnect(): Promise<void> {
    const client = this.browserClient;
    this.browserClient = undefined;
    await client?.close();
  }

  private createCdpClient(url: string): WebSocketCdpClient {
    return new WebSocketCdpClient(url, { requestTimeoutMs: this.requestTimeoutMs });
  }

  async controlRequest<TResult = unknown>(
    method: "GET" | "POST" | "DELETE",
    endpoint: string,
    body?: unknown,
    options: ControlRequestOptions = {}
  ): Promise<TResult> {
    const state = await this.start();
    const url = new URL(endpoint, state.controlUrl).href;
    const timeoutMs =
      (options.timeoutMs ?? this.requestTimeoutMs) +
      (options.longPollMs !== undefined ? options.longPollMs + LONG_POLL_SLACK_MS : 0);
    const init: RequestInit = {
      method,
      headers: { "content-type": "application/json" },
      signal: options.signal
        ? AbortSignal.any([AbortSignal.timeout(timeoutMs), options.signal])
        : AbortSignal.timeout(timeoutMs)
    };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }
    let res: Response;
    let text: string;
    try {
      res = await fetch(url, init);
      text = await res.text();
    } catch (err) {
      if (options.signal?.aborted) {
        throw err;
      }
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        throw new Error(`Gordian did not answer ${method} ${endpoint} within ${timeoutMs}ms.`);
      }
      throw new Error(
        `Cannot reach Gordian at ${state.controlUrl} (${method} ${endpoint}): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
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
      throw new ControlApiError(msg, res.status, method, endpoint);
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
      await this.browserClient.close();
      this.browserClient = undefined;
    }

    let quitAccepted = false;
    if (controlUrl) {
      try {
        const res = await fetch(`${controlUrl}/v1/app/quit`, {
          method: "POST",
          signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS)
        });
        quitAccepted = res.ok;
      } catch (err) {
        // Not fatal: the process is terminated by signal below.
        warn("Graceful quit request failed; terminating the app process", err);
      }
    }

    if (quitAccepted && pid !== undefined && isProcessAlive(pid)) {
      const graceDeadline = Date.now() + QUIT_GRACE_MS;
      while (Date.now() < graceDeadline && isProcessAlive(pid)) {
        await new Promise((r) => setTimeout(r, EXIT_POLL_MS));
      }
    }

    if (pid !== undefined && isProcessAlive(pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already exited.
      }
      const termDeadline = Date.now() + TERM_GRACE_MS;
      while (Date.now() < termDeadline && isProcessAlive(pid)) {
        await new Promise((r) => setTimeout(r, EXIT_POLL_MS));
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
    await removeStateFile(this.desktopFilePath);
    await removeStateFile(this.stateFilePath);
  }

  /**
   * Attaches to the app recorded in desktop.json/daemon.json. Dead PIDs, corrupt files and
   * records whose port no longer answers as that PID are treated as stale and removed; a live
   * but unresponsive app is reported instead of silently spawning a second instance that would
   * lose the single-instance lock.
   */
  async tryAttachExisting(
    options: { duringStartup?: boolean; allowUnresponsive?: boolean } = {}
  ): Promise<DaemonStateRecord | undefined> {
    const candidatePath = existsSync(this.desktopFilePath)
      ? this.desktopFilePath
      : existsSync(this.stateFilePath)
        ? this.stateFilePath
        : undefined;
    if (!candidatePath) {
      return undefined;
    }

    let parsed: Partial<DesktopStateRecord & DaemonStateRecord>;
    try {
      parsed = JSON.parse(await readFile(candidatePath, "utf8")) as typeof parsed;
    } catch (err) {
      if (options.duringStartup) {
        return undefined; // The app may still be writing the file.
      }
      warn(`Discarding unreadable ${path.basename(candidatePath)}`, err);
      await removeStateFile(candidatePath);
      return undefined;
    }

    if (!parsed.pid || !parsed.controlUrl || !parsed.webSocketDebuggerUrl || !isProcessAlive(parsed.pid)) {
      await this.removeStateFiles();
      return undefined;
    }

    const health = await this.probeHealth(parsed.controlUrl, parsed.pid);
    if (health === "stale") {
      await this.removeStateFiles();
      return undefined;
    }
    if (health === "unresponsive" && !options.allowUnresponsive) {
      if (options.duringStartup) {
        return undefined;
      }
      throw new Error(
        `Gordian (pid ${parsed.pid}) is running for ${this.stateDir} but its control server at ` +
          `${parsed.controlUrl} is not responding. Run \`gordian app stop\` or end pid ${parsed.pid}.`
      );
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
  }

  private async probeHealth(
    controlUrl: string,
    pid: number
  ): Promise<"ok" | "stale" | "unresponsive"> {
    try {
      const res = await fetch(`${controlUrl}/v1/health`, {
        signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS)
      });
      if (!res.ok) {
        return "stale";
      }
      const body = (await res.json()) as { pid?: unknown };
      // Another process reusing the port (or a recycled PID) is not our app.
      return body.pid === pid ? "ok" : "stale";
    } catch (err) {
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        return "unresponsive";
      }
      // Connection refused: nothing listens on the recorded port, so the record is stale.
      return "stale";
    }
  }

  private async removeStateFiles(): Promise<void> {
    await removeStateFile(this.desktopFilePath);
    await removeStateFile(this.stateFilePath);
  }

  private async spawnElectronBrowser(): Promise<DaemonStateRecord> {
    await mkdir(this.stateDir, { recursive: true });
    await this.removeStateFiles();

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

    const bundle = target.isPackagedApp ? extractMacOsAppBundle(target.executablePath) : undefined;
    const viaLaunchServices = bundle !== undefined && process.platform === "darwin";
    const child = viaLaunchServices
      ? spawnThroughLaunchServices(bundle, args, logFd)
      : spawn(target.executablePath, args, {
          stdio: ["ignore", logFd, logFd],
          detached,
          env: buildCleanElectronEnv()
        });
    closeSync(logFd);

    if (detached) {
      child.unref();
    }
    this.childProcess = child;

    const timeoutMs = this.options.startupTimeoutMs ?? DEFAULT_DAEMON_START_TIMEOUT_MS;
    let record: DaemonStateRecord;
    try {
      record = await this.waitForDesktopReady(child, spawnStartedAtMs, timeoutMs, logPath, viaLaunchServices);
    } catch (err) {
      // Never leave a half-started app behind; it would hold the profile lock.
      if (viaLaunchServices) {
        killAppsUsingStateDir(this.stateDir);
      } else if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      throw err;
    }
    this.state = record;

    this.browserClient = this.createCdpClient(record.webSocketDebuggerUrl);
    await this.browserClient.connect();
    return record;
  }

  private async waitForDesktopReady(
    child: ChildProcess,
    spawnStartedAtMs: number,
    timeoutMs: number,
    logPath: string,
    launcherOnly = false
  ): Promise<DaemonStateRecord> {
    const deadline = Date.now() + timeoutMs;
    let exitedCode: number | null = null;
    let exitedSignal: NodeJS.Signals | null = null;
    let hasExited = false;

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      // `open` returns as soon as LaunchServices has started the app; only its failure matters.
      if (launcherOnly && code === 0) {
        return;
      }
      hasExited = true;
      exitedCode = code;
      exitedSignal = signal;
    };
    child.once("exit", onExit);

    try {
      while (Date.now() < deadline) {
        if (hasExited) {
          const logTail = await readLogTail(logPath);
          throw new Error(
            `Gordian Electron exited before ready (code=${exitedCode}, signal=${exitedSignal}): ${logTail}`
          );
        }

        const info = existsSync(this.desktopFilePath)
          ? await stat(this.desktopFilePath).catch((err: unknown) => {
              // Raced with the app rewriting the file; the next poll sees it.
              if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
              return undefined;
            })
          : undefined;
        if (info && info.mtimeMs + 100 >= spawnStartedAtMs) {
          const attached = await this.tryAttachExisting({ duringStartup: true });
          if (attached) {
            return attached;
          }
        }

        await new Promise((r) => setTimeout(r, READY_POLL_MS));
      }

      const logTail = await readLogTail(logPath);
      throw new Error(
        `Timed out (${timeoutMs}ms) waiting for Gordian Electron to start. Log tail: ${logTail}`
      );
    } finally {
      child.off("exit", onExit);
    }
  }
}

/**
 * Starts Gordian.app through LaunchServices instead of as a child of the calling shell. macOS
 * then treats Gordian as responsible for its own privacy permissions (reading Chrome's data needs
 * Full Disk Access granted to Gordian, not to whatever terminal or agent ran the CLI). `-g` keeps
 * it in the background, `-n` allows one instance per state directory.
 */
function spawnThroughLaunchServices(bundle: string, args: readonly string[], logFd: number): ChildProcess {
  return spawn(OPEN_COMMAND, ["-n", "-g", "-a", bundle, "--args", ...args], {
    stdio: ["ignore", logFd, logFd],
    env: buildCleanElectronEnv()
  });
}

/** The app was started by LaunchServices, so its pid is found by its unique state directory. */
function killAppsUsingStateDir(stateDir: string): void {
  const found = spawnSync(PGREP_COMMAND, ["-f", `--state-dir=${stateDir}`], { encoding: "utf8" });
  for (const line of found.stdout.split("\n")) {
    const pid = Number.parseInt(line, 10);
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (err) {
        warn(`Could not stop half-started Gordian (pid ${pid})`, err);
      }
    }
  }
}

export function extractMacOsAppBundle(executablePath: string): string | undefined {
  const match = executablePath.match(/^(.*\.app)\/Contents\/MacOS\/[^/]+$/);
  return match?.[1];
}
