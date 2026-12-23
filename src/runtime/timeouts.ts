/**
 * Client-side time budgets shared by the CLI, daemon, SDK runtime and CDP client.
 * Every network round trip to the desktop app is bounded so an agent never hangs on a
 * wedged renderer, a closed tab or a dead control server.
 */

/** Control API (loopback HTTP) request budget. */
export const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;
/** Single CDP command budget. */
export const DEFAULT_CDP_TIMEOUT_MS = 15_000;
/** Budget for opening the CDP WebSocket. */
export const DEFAULT_CDP_CONNECT_TIMEOUT_MS = 10_000;
/** Page navigation (goto/reload) budget. */
export const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000;
/** Bounded wait for a freshly spawned desktop app to publish desktop.json. */
export const DEFAULT_DAEMON_START_TIMEOUT_MS = 20_000;
/** Health probe of a recorded desktop app before attaching to it. */
export const HEALTH_PROBE_TIMEOUT_MS = 2_500;

/** Overrides every default above when set (the CLI `--timeout` flag takes precedence). */
export const TIMEOUT_ENV_VAR = "GORDIAN_TIMEOUT_MS";

export function parseTimeoutMs(raw: string | undefined, source: string): number | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${source} must be a positive integer number of milliseconds (got "${raw}").`);
  }
  return value;
}

/** Explicit value, else `GORDIAN_TIMEOUT_MS`, else the given default. */
export function resolveTimeoutMs(explicit: number | undefined, fallback: number): number {
  if (explicit !== undefined) {
    return explicit;
  }
  return parseTimeoutMs(process.env[TIMEOUT_ENV_VAR], TIMEOUT_ENV_VAR) ?? fallback;
}

/** Warnings go to stderr so stdout stays machine-readable JSON for agents. */
export function warn(context: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[gordian] ${context}: ${message}\n`);
}
