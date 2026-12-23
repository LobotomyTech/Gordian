import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Standard CDP transport interface.
 * Any WebSocket client or mock transport implementing `send` can drive Gordian.
 */
export interface CdpClient {
  send<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string
  ): Promise<TResult>;
}

export type GordianRuntimeChannel = "electron-builtin";

export const DEFAULT_RUNTIME_CHANNEL: GordianRuntimeChannel = "electron-builtin";

/** Minimum Chromium milestone bundled inside Electron for modern CDP permissions/AX APIs. */
export const MINIMUM_CHROMIUM_MILESTONE = 130;

export interface ElectronLaunchOptions {
  /** State directory storing desktop.json, profiles.json, and electron-data/. */
  stateDir: string;
  /** Explicit absolute path to Gordian.app binary or Electron binary. */
  executablePath?: string;
  /** Explicit path to compiled Electron main entry (when launching raw Electron binary). */
  electronMainEntry?: string;
  /** Remote debugging port bound on localhost (0 requests an ephemeral free port). */
  remoteDebuggingPort?: number;
  /** Local HTTP control API port (0 requests an ephemeral free port). */
  controlPort?: number;
  /** Hide desktop window for automated headless test runs (default: false). */
  headless?: boolean;
  /** Extra CLI flags appended to Electron launch args. */
  extraArgs?: readonly string[];
}

export interface DaemonEndpoint {
  pid: number;
  webSocketDebuggerUrl: string;
  userDataDir: string;
  controlUrl?: string;
  controlPort?: number;
  cdpPort?: number;
  engine?: "electron";
}

export interface ElectronLaunchTarget {
  executablePath: string;
  /** True when launching the packaged Gordian.app binary (which embeds the main entry). */
  isPackagedApp: boolean;
  electronMainEntry?: string;
}

export interface ElectronLaunchPlan {
  channel: GordianRuntimeChannel;
  minimumMilestone: number;
  executableCandidates: readonly ElectronLaunchTarget[];
  args: string[];
}

export const GORDIAN_BASELINE_FLAGS: readonly string[] = [
  "--disable-blink-features=AutomationControlled",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding"
];

export function resolveLocalElectronMainEntry(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(thisDir, "..", "electron", "main.js");
}

export function resolveLocalElectronBinary(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(thisDir, "..", "..", "..");
  return path.join(repoRoot, "node_modules", ".bin", "electron");
}

/**
 * Resolve Electron executable candidates for Gordian.
 * Never discovers or invokes external Google Chrome.
 */
export function getDefaultElectronExecutableCandidates(
  platform: NodeJS.Platform = process.platform,
  preferLocal = false
): ElectronLaunchTarget[] {
  const localElectronBin = resolveLocalElectronBinary();
  const localMainEntry = resolveLocalElectronMainEntry();

  const localTarget: ElectronLaunchTarget = {
    executablePath: localElectronBin,
    isPackagedApp: false,
    electronMainEntry: localMainEntry
  };

  const packagedTargets: ElectronLaunchTarget[] =
    platform === "darwin"
      ? [
          {
            executablePath: "/Applications/Gordian.app/Contents/MacOS/Gordian",
            isPackagedApp: true
          }
        ]
      : [];

  return preferLocal
    ? [localTarget, ...packagedTargets]
    : [...packagedTargets, localTarget];
}

export function buildElectronLaunchArgs(
  options: ElectronLaunchOptions,
  target: ElectronLaunchTarget,
  resolvedCdpPort: number
): string[] {
  const args: string[] = [];
  if (!target.isPackagedApp) {
    const mainEntry = options.electronMainEntry ?? target.electronMainEntry ?? resolveLocalElectronMainEntry();
    args.push(mainEntry);
  }

  args.push(
    `--state-dir=${options.stateDir}`,
    `--remote-debugging-port=${resolvedCdpPort}`,
    `--control-port=${options.controlPort ?? 0}`
  );

  if (options.headless) {
    args.push("--headless");
  }

  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }

  return args;
}

export function resolveElectronLaunchPlan(
  options: ElectronLaunchOptions,
  platform: NodeJS.Platform = process.platform
): ElectronLaunchPlan {
  // The installed, signed Gordian.app is the default: Keychain and privacy grants belong to it.
  // Tests and development builds opt into the repo's Electron explicitly.
  const preferLocal = process.env.GORDIAN_USE_LOCAL_ELECTRON === "1";

  const executableCandidates: ElectronLaunchTarget[] = options.executablePath
    ? [
        {
          executablePath: options.executablePath,
          isPackagedApp: options.executablePath.includes("Gordian.app"),
          ...(options.electronMainEntry !== undefined
            ? { electronMainEntry: options.electronMainEntry }
            : {})
        }
      ]
    : getDefaultElectronExecutableCandidates(platform, preferLocal);

  const primary = executableCandidates[0] ?? {
    executablePath: resolveLocalElectronBinary(),
    isPackagedApp: false,
    electronMainEntry: resolveLocalElectronMainEntry()
  };

  return {
    channel: DEFAULT_RUNTIME_CHANNEL,
    minimumMilestone: MINIMUM_CHROMIUM_MILESTONE,
    executableCandidates,
    args: buildElectronLaunchArgs(options, primary, options.remoteDebuggingPort ?? 9333)
  };
}
