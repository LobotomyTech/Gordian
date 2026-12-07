import { execFile, spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { WebSocketCdpClient } from "../cdp/client.js";
import {
  resolveChromeLaunchPlan,
  type ChromeReleaseChannel,
  type ChromiumLaunchOptions,
  type DaemonEndpoint
} from "./types.js";

const execFileAsync = promisify(execFile);

export interface DaemonStateRecord extends DaemonEndpoint {
  executablePath: string;
  headless: boolean;
  channel: ChromeReleaseChannel;
  startedAt: string;
  controlSocketPath?: string;
}

export interface AgentiumDaemonOptions {
  /** Base state directory for daemon.json & default profile (default: ~/.agentium). */
  stateDir?: string;
  /** User data directory passed to Chrome (default: <stateDir>/profiles/default). */
  userDataDir?: string;
  /** Explicit Chrome / Chrome for Testing binary path. */
  executablePath?: string;
  /** Target upstream release channel (default: "chrome-for-testing"). */
  channel?: ChromeReleaseChannel;
  /** Run headless (default: false; headful background mode unless explicitly requested). */
  headless?: boolean;
  /** Remote debugging port (0 lets Chrome bind an ephemeral localhost port). */
  remoteDebuggingPort?: number;
  /** Extra Chrome launch flags. */
  extraArgs?: readonly string[];
  /** Enable stealth launch flags (default: true). */
  enableStealthFlags?: boolean;
  /** Startup timeout in ms (default: 15000). */
  startupTimeoutMs?: number;
  /** Detach Chrome process so daemon can outlive short-lived callers (default: false). */
  detached?: boolean;
}

export function getDefaultStateDir(): string {
  return path.join(os.homedir(), ".agentium");
}

export function findInstalledChromeExecutable(
  candidates: readonly string[]
): string | undefined {
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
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

/**
 * Persistent Chrome daemon & CDP WebSocket connection pool.
 * Eliminates per-CLI cold starts and exposes headless/headful switching on the same profile.
 */
export class AgentiumDaemon {
  readonly stateDir: string;
  readonly stateFilePath: string;
  private options: AgentiumDaemonOptions;
  private process: ChildProcess | undefined;
  private state: DaemonStateRecord | undefined;
  private browserClient: WebSocketCdpClient | undefined;

  constructor(options: AgentiumDaemonOptions = {}) {
    this.stateDir = options.stateDir ?? getDefaultStateDir();
    this.stateFilePath = path.join(this.stateDir, "daemon.json");
    this.options = { ...options };
  }

  get currentState(): DaemonStateRecord | undefined {
    return this.state;
  }

  /**
   * Ensure a Chrome daemon is running (attaches to an existing live daemon if present,
   * otherwise spawns a new one) and returns a warm CDP WebSocket client.
   */
  async start(): Promise<DaemonStateRecord> {
    if (this.state && isProcessAlive(this.state.pid)) {
      return this.state;
    }

    const existing = await this.tryAttachExisting();
    if (existing) {
      return existing;
    }

    return this.spawnFreshChrome();
  }

  /**
   * Returns a pooled, connected CDP WebSocket client for the running Chrome daemon.
   */
  async getClient(): Promise<WebSocketCdpClient> {
    const state = await this.start();
    if (this.browserClient?.isConnected) {
      return this.browserClient;
    }
    this.browserClient = new WebSocketCdpClient(state.webSocketDebuggerUrl);
    await this.browserClient.connect();
    return this.browserClient;
  }

  /**
   * Switch between headless and headful modes while retaining the same persistent userDataDir.
   */
  async setHeadless(headless: boolean): Promise<DaemonStateRecord> {
    if (!this.state) {
      await this.tryAttachExisting();
    }
    if (this.state && this.state.headless === headless && isProcessAlive(this.state.pid)) {
      return this.state;
    }
    await this.stop();
    this.options = { ...this.options, headless };
    return this.spawnFreshChrome();
  }

  async stop(): Promise<void> {
    const child = this.process;
    const pid = child?.pid ?? this.state?.pid;
    const exitPromise =
      child && child.exitCode === null
        ? new Promise<void>((resolve) => {
            child.once("exit", () => resolve());
          })
        : undefined;

    if (this.browserClient) {
      try {
        await this.browserClient.send("Browser.close");
      } catch {
        // Fallback to process termination if CDP close fails or socket already dropped.
      }
      await this.browserClient.close().catch(() => undefined);
      this.browserClient = undefined;
    }

    if (exitPromise) {
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 2000))]);
    } else if (pid !== undefined && isProcessAlive(pid)) {
      const graceDeadline = Date.now() + 2000;
      while (Date.now() < graceDeadline && isProcessAlive(pid)) {
        await new Promise((r) => setTimeout(r, 40));
      }
    }

    if (pid !== undefined && isProcessAlive(pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Ignore ESRCH if process exited concurrently.
      }
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && isProcessAlive(pid)) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (isProcessAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Process already exited.
        }
      }
    }

    const activeDir = this.state?.userDataDir ?? this.options.userDataDir;
    if (activeDir) {
      await rm(path.join(activeDir, "DevToolsActivePort"), { force: true }).catch(() => undefined);
      // If we had to signal Chrome down, wait until SingletonLock clears or no process holds userDataDir.
      const lockDeadline = Date.now() + 1000;
      while (Date.now() < lockDeadline && existsSync(path.join(activeDir, "SingletonLock"))) {
        if (!(await findBrowserPidByUserDataDir(activeDir, 100))) {
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      if (!(await findBrowserPidByUserDataDir(activeDir, 100))) {
        await rm(path.join(activeDir, "SingletonLock"), { force: true }).catch(() => undefined);
      }
    }

    this.process = undefined;
    this.state = undefined;
    await rm(this.stateFilePath, { force: true });
  }

  async tryAttachExisting(): Promise<DaemonStateRecord | undefined> {
    if (!existsSync(this.stateFilePath)) {
      return undefined;
    }
    try {
      const raw = await readFile(this.stateFilePath, "utf8");
      const record = JSON.parse(raw) as DaemonStateRecord;
      if (!isProcessAlive(record.pid)) {
        await rm(this.stateFilePath, { force: true });
        return undefined;
      }

      const client = new WebSocketCdpClient(record.webSocketDebuggerUrl);
      try {
        await client.connect();
        await Promise.race([
          client.send("Browser.getVersion"),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("Daemon health probe timed out")), 3000)
          )
        ]);
      } catch (err) {
        await client.close().catch(() => undefined);
        throw err;
      }
      this.browserClient = client;
      this.state = record;
      return record;
    } catch {
      return undefined;
    }
  }

  private async spawnFreshChrome(): Promise<DaemonStateRecord> {
    const userDataDir =
      this.options.userDataDir ?? path.join(this.stateDir, "profiles", "default");
    await mkdir(this.stateDir, { recursive: true });
    await mkdir(userDataDir, { recursive: true });
    // Clear any stale DevToolsActivePort before spawning Chrome so port polling never reads an old endpoint.
    await rm(path.join(userDataDir, "DevToolsActivePort"), { force: true });

    const headless = this.options.headless ?? false;
    const launchOptions: ChromiumLaunchOptions = {
      userDataDir,
      remoteDebuggingPort: this.options.remoteDebuggingPort ?? 0,
      headless,
      enableStealthFlags: this.options.enableStealthFlags ?? true
    };
    if (this.options.channel !== undefined) {
      launchOptions.channel = this.options.channel;
    }
    if (this.options.executablePath !== undefined) {
      launchOptions.executablePath = this.options.executablePath;
    }
    if (this.options.extraArgs !== undefined) {
      launchOptions.extraArgs = this.options.extraArgs;
    }

    const plan = resolveChromeLaunchPlan(launchOptions);
    const executablePath = findInstalledChromeExecutable(plan.executableCandidates);
    if (!executablePath) {
      throw new Error(
        `No Chrome / Chrome for Testing executable found. Checked: ${plan.executableCandidates.join(", ")}`
      );
    }

    const spawnStartedAtMs = Date.now();
    const startupTimeoutMs = this.options.startupTimeoutMs ?? 15_000;
    const macAppBundle =
      process.platform === "darwin" && !headless
        ? extractMacOsAppBundle(executablePath)
        : undefined;

    let wsUrl: string;
    let pid: number | undefined;

    if (macAppBundle) {
      // Launch via `open -g -n` on macOS so headful Chrome never activates or steals foreground focus.
      await execFileAsync("open", ["-g", "-n", "-a", macAppBundle, "--args", ...plan.args]);
      wsUrl = await waitForDevToolsActivePort(userDataDir, startupTimeoutMs, spawnStartedAtMs);
      pid = await findBrowserPidByUserDataDir(userDataDir);
      this.process = undefined;
    } else {
      const detached = this.options.detached ?? false;
      const chromeLogPath = detached ? path.join(this.stateDir, "chrome.log") : undefined;
      const logFd = chromeLogPath ? openSync(chromeLogPath, "w") : undefined;
      const child = spawn(executablePath, plan.args, {
        stdio: logFd !== undefined ? ["ignore", logFd, logFd] : ["ignore", "pipe", "pipe"],
        detached
      });
      if (logFd !== undefined) {
        closeSync(logFd);
      }
      if (detached) {
        child.unref();
      }
      this.process = child;
      wsUrl = await this.waitForWebSocketUrl(
        child,
        userDataDir,
        startupTimeoutMs,
        spawnStartedAtMs,
        chromeLogPath
      );
      pid = child.pid;
    }

    if (!pid) {
      throw new Error("Chrome spawned without a valid PID.");
    }

    const record: DaemonStateRecord = {
      pid,
      webSocketDebuggerUrl: wsUrl,
      userDataDir,
      executablePath,
      headless,
      channel: plan.channel,
      startedAt: new Date().toISOString()
    };

    this.state = record;
    await writeFile(this.stateFilePath, JSON.stringify(record, null, 2), "utf8");

    this.browserClient = new WebSocketCdpClient(wsUrl);
    await this.browserClient.connect();

    return record;
  }

  private waitForWebSocketUrl(
    child: ChildProcess,
    userDataDir: string,
    timeoutMs: number,
    spawnStartedAtMs: number,
    chromeLogPath?: string
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      let stderrBuf = "";
      let settled = false;

      const finish = (err?: Error, wsUrl?: string) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        clearInterval(activePortPoller);
        child.stderr?.off("data", onStderr);
        child.off("exit", onExit);
        if (err) {
          reject(err);
        } else if (wsUrl) {
          resolve(wsUrl);
        }
      };

      const onStderr = (chunk: Buffer | string) => {
        stderrBuf += chunk.toString();
        const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match?.[1]) {
          finish(undefined, match[1]);
        }
      };

      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        void (async () => {
          if (chromeLogPath && existsSync(chromeLogPath)) {
            stderrBuf = await readFile(chromeLogPath, "utf8").catch(() => stderrBuf);
          }
          finish(
            new Error(
              `Chrome exited before exposing CDP (code=${code}, signal=${signal}): ${stderrBuf.slice(-400)}`
            )
          );
        })();
      };

      child.stderr?.on("data", onStderr);
      child.once("exit", onExit);

      // Backup discovery via DevToolsActivePort file (and detached chrome.log) in case stderr buffering delays output.
      const activePortPath = path.join(userDataDir, "DevToolsActivePort");
      const activePortPoller = setInterval(async () => {
        if (chromeLogPath && existsSync(chromeLogPath)) {
          try {
            const logText = await readFile(chromeLogPath, "utf8");
            const match = logText.match(/DevTools listening on (ws:\/\/[^\s]+)/);
            if (match?.[1]) {
              finish(undefined, match[1]);
              return;
            }
          } catch {
            // Retry on next tick.
          }
        }
        if (!existsSync(activePortPath)) {
          return;
        }
        try {
          const info = await stat(activePortPath);
          if (info.mtimeMs + 50 < spawnStartedAtMs) {
            return;
          }
          const content = await readFile(activePortPath, "utf8");
          const [portLine, pathLine] = content.trim().split(/\r?\n/);
          if (portLine && pathLine && /^\d+$/.test(portLine.trim())) {
            finish(undefined, `ws://127.0.0.1:${portLine.trim()}${pathLine.trim()}`);
          }
        } catch {
          // Retry on next poll interval until file write finishes.
        }
      }, 50);

      const timer = setTimeout(async () => {
        if (chromeLogPath && existsSync(chromeLogPath)) {
          stderrBuf = await readFile(chromeLogPath, "utf8").catch(() => stderrBuf);
        }
        finish(
          new Error(
            `Timed out (${timeoutMs}ms) waiting for Chrome DevTools WebSocket URL. Stderr: ${stderrBuf.slice(-400)}`
          )
        );
      }, timeoutMs);
    });
  }
}

export function extractMacOsAppBundle(executablePath: string): string | undefined {
  const match = executablePath.match(/^(.*\.app)\/Contents\/MacOS\/[^/]+$/);
  return match?.[1];
}

async function waitForDevToolsActivePort(
  userDataDir: string,
  timeoutMs: number,
  spawnStartedAtMs: number
): Promise<string> {
  const activePortPath = path.join(userDataDir, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(activePortPath)) {
      try {
        const info = await stat(activePortPath);
        if (info.mtimeMs + 50 >= spawnStartedAtMs) {
          const content = await readFile(activePortPath, "utf8");
          const [portLine, pathLine] = content.trim().split(/\r?\n/);
          if (portLine && pathLine && /^\d+$/.test(portLine.trim())) {
            return `ws://127.0.0.1:${portLine.trim()}${pathLine.trim()}`;
          }
        }
      } catch {
        // Retry until DevToolsActivePort write completes.
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out (${timeoutMs}ms) waiting for DevToolsActivePort in ${userDataDir}`);
}

async function findBrowserPidByUserDataDir(
  userDataDir: string,
  timeoutMs = 3000
): Promise<number | undefined> {
  const marker = `--user-data-dir=${userDataDir}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const { stdout } = await execFileAsync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
      for (const line of stdout.split(/\r?\n/)) {
        if (line.includes(marker) && !line.includes("--type=")) {
          const pidStr = line.trim().split(/\s+/)[0];
          const parsed = pidStr ? Number.parseInt(pidStr, 10) : Number.NaN;
          if (Number.isFinite(parsed) && parsed > 0) {
            return parsed;
          }
        }
      }
    } catch {
      // Retry briefly if process table snapshot is transient.
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return undefined;
}
