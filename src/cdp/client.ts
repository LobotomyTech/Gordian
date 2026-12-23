import type { CdpClient } from "../daemon/types.js";
import {
  DEFAULT_CDP_CONNECT_TIMEOUT_MS,
  DEFAULT_CDP_TIMEOUT_MS,
  resolveTimeoutMs,
  warn
} from "../runtime/timeouts.js";

export interface CdpEventPacket {
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

interface CdpResponsePacket {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
  sessionId: string | undefined;
}

/**
 * Session-scoped events that fail every in-flight command. Closed sessions stay dead; a crashed
 * renderer can still be reloaded on the same session, so later commands are allowed through.
 */
const SESSION_END_EVENTS: Readonly<Record<string, { reason: string; permanent: boolean }>> = {
  "Target.detachedFromTarget": { reason: "the tab was closed", permanent: true },
  "Inspector.detached": { reason: "the tab was closed", permanent: true },
  "Inspector.targetCrashed": { reason: "the tab crashed", permanent: false }
};

export interface CdpSendOptions {
  /** Overrides the client-wide command budget for this call. */
  timeoutMs?: number;
}

export interface WaitForEventOptions {
  /** Reject immediately when this session's tab closes or crashes instead of waiting out the timeout. */
  sessionId?: string;
  /** Stop waiting (and release the timer) when the caller no longer needs the event. */
  signal?: AbortSignal;
}

export type CdpEventListener = (params: Record<string, unknown>, sessionId?: string) => void;

export interface WebSocketCdpClientOptions {
  /** Default CDP command timeout in ms (default: GORDIAN_TIMEOUT_MS or 15000). */
  requestTimeoutMs?: number;
  /** WebSocket open timeout in ms (default: 10000). */
  connectTimeoutMs?: number;
}

/**
 * Standard CDP over WebSocket client supporting flattened `sessionId` multiplexing
 * so one persistent browser WebSocket drives all isolated contexts and pages.
 */
export class WebSocketCdpClient implements CdpClient {
  private readonly url: string;
  readonly requestTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private ws: WebSocket | undefined;
  private nextId = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Map<string, Set<CdpEventListener>>();
  private connectPromise: Promise<void> | undefined;
  private closed = false;
  /** sessionId -> reason, so later commands on a dead tab fail fast with a clear message. */
  private readonly endedSessions = new Map<string, string>();
  private readonly sessionEndWatchers = new Map<string, Set<(reason: string) => void>>();
  /** Open event waits; close() rejects them so their timers cannot keep a CLI process alive. */
  private readonly activeWaits = new Set<(reason: string) => void>();
  private connectionGeneration = 0;

  constructor(url: string, options: WebSocketCdpClientOptions = {}) {
    this.url = url;
    this.requestTimeoutMs = resolveTimeoutMs(options.requestTimeoutMs, DEFAULT_CDP_TIMEOUT_MS);
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CDP_CONNECT_TIMEOUT_MS;
  }

  /** Increments on every (re)connect; sessions from an older generation no longer exist. */
  get generation(): number {
    return this.connectionGeneration;
  }

  get isConnected(): boolean {
    return this.ws !== undefined && this.ws.readyState === WebSocket.OPEN;
  }

  async connect(): Promise<void> {
    if (this.isConnected) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.closed = false;
    this.connectPromise = new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.url);
      let settled = false;
      const connectTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.connectPromise = undefined;
          ws.close();
          reject(new Error(`Timed out (${this.connectTimeoutMs}ms) connecting to CDP at ${this.url}`));
        }
      }, this.connectTimeoutMs);

      ws.addEventListener("open", () => {
        clearTimeout(connectTimer);
        if (settled) {
          return;
        }
        this.ws = ws;
        settled = true;
        this.connectPromise = undefined;
        this.connectionGeneration += 1;
        this.endedSessions.clear();
        resolve();
      });

      ws.addEventListener("message", (event) => {
        void this.handleMessage(event.data);
      });

      ws.addEventListener("error", () => {
        const err = new Error(`CDP WebSocket error on ${this.url}`);
        clearTimeout(connectTimer);
        if (!settled) {
          settled = true;
          this.connectPromise = undefined;
          reject(err);
        }
      });

      ws.addEventListener("close", () => {
        clearTimeout(connectTimer);
        this.ws = undefined;
        this.connectPromise = undefined;
        const closeErr = new Error("CDP WebSocket connection closed");
        for (const [id, req] of this.pending) {
          clearTimeout(req.timer);
          req.reject(closeErr);
          this.pending.delete(id);
        }
        if (!settled) {
          settled = true;
          reject(closeErr);
        }
      });
    });

    return this.connectPromise;
  }

  async send<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    options: CdpSendOptions = {}
  ): Promise<TResult> {
    if (this.closed) {
      throw new Error(`CDP client is closed (cannot send ${method})`);
    }
    const endedReason = sessionId !== undefined ? this.endedSessions.get(sessionId) : undefined;
    if (endedReason) {
      throw new Error(`Cannot run ${method}: ${endedReason}.`);
    }
    if (!this.isConnected) {
      await this.connect();
    }
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error(`CDP WebSocket is not open (cannot send ${method})`);
    }

    const id = ++this.nextId;
    const payload: Record<string, unknown> = { id, method };
    if (params !== undefined) {
      payload.params = params;
    }
    if (sessionId !== undefined) {
      payload.sessionId = sessionId;
    }

    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    return new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout (${timeoutMs}ms) calling ${method}`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        method,
        sessionId
      });

      ws.send(JSON.stringify(payload));
    });
  }

  on(method: string, listener: CdpEventListener): void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(listener);
  }

  off(method: string, listener: CdpEventListener): void {
    this.listeners.get(method)?.delete(listener);
  }

  waitForEvent<TParams extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    predicate?: (params: TParams, sessionId?: string) => boolean,
    timeoutMs: number = this.requestTimeoutMs,
    options: WaitForEventOptions = {}
  ): Promise<{ params: TParams; sessionId?: string }> {
    return new Promise((resolve, reject) => {
      const watchedSession = options.sessionId;
      const cleanup = (): void => {
        clearTimeout(timer);
        this.off(method, handler);
        this.activeWaits.delete(onSessionEnd);
        options.signal?.removeEventListener("abort", onAbort);
        if (watchedSession !== undefined) {
          this.sessionEndWatchers.get(watchedSession)?.delete(onSessionEnd);
        }
      };
      const onSessionEnd = (reason: string): void => {
        cleanup();
        reject(new Error(`Stopped waiting for ${method}: ${reason}.`));
      };
      const onAbort = (): void => {
        cleanup();
        reject(new Error(`Stopped waiting for ${method}: no longer needed.`));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out waiting for CDP event ${method} after ${timeoutMs}ms`));
      }, timeoutMs);
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });

      const handler: CdpEventListener = (params, sessionId) => {
        const typed = params as TParams;
        if (predicate && !predicate(typed, sessionId)) {
          return;
        }
        cleanup();
        const result: { params: TParams; sessionId?: string } = { params: typed };
        if (sessionId !== undefined) {
          result.sessionId = sessionId;
        }
        resolve(result);
      };

      this.on(method, handler);
      this.activeWaits.add(onSessionEnd);
      if (watchedSession !== undefined) {
        const ended = this.endedSessions.get(watchedSession);
        if (ended) {
          onSessionEnd(ended);
          return;
        }
        let watchers = this.sessionEndWatchers.get(watchedSession);
        if (!watchers) {
          watchers = new Set();
          this.sessionEndWatchers.set(watchedSession, watchers);
        }
        watchers.add(onSessionEnd);
      }
    });
  }

  /** Fails every in-flight command and event wait bound to a session whose tab went away. */
  private endSession(sessionId: string, reason: string, permanent: boolean): void {
    if (permanent) {
      this.endedSessions.set(sessionId, reason);
    }
    for (const [id, req] of this.pending) {
      if (req.sessionId === sessionId) {
        clearTimeout(req.timer);
        this.pending.delete(id);
        req.reject(new Error(`CDP ${req.method} failed: ${reason}.`));
      }
    }
    const watchers = this.sessionEndWatchers.get(sessionId);
    this.sessionEndWatchers.delete(sessionId);
    for (const watcher of watchers ?? []) {
      watcher(reason);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const abortWait of [...this.activeWaits]) {
      abortWait("the CDP client was closed");
    }
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(new Error(`CDP client closed while awaiting ${req.method}`));
      this.pending.delete(id);
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const ws = this.ws;
      await new Promise<void>((resolve) => {
        ws.addEventListener("close", () => resolve(), { once: true });
        ws.close();
      });
    }
    this.ws = undefined;
  }

  private async handleMessage(raw: unknown): Promise<void> {
    let text: string;
    if (typeof raw === "string") {
      text = raw;
    } else if (raw instanceof ArrayBuffer) {
      text = Buffer.from(raw).toString("utf8");
    } else if (typeof Blob !== "undefined" && raw instanceof Blob) {
      text = await raw.text();
    } else {
      text = String(raw);
    }

    let packet: CdpResponsePacket;
    try {
      packet = JSON.parse(text) as CdpResponsePacket;
    } catch (err) {
      warn("Ignoring malformed CDP message", err);
      return;
    }

    if (packet.id !== undefined) {
      const req = this.pending.get(packet.id);
      if (!req) {
        return;
      }
      this.pending.delete(packet.id);
      clearTimeout(req.timer);

      if (packet.error) {
        const msg = packet.error.message ?? "Unknown CDP error";
        req.reject(new Error(`CDP error (${req.method}): ${msg}`));
      } else {
        req.resolve(packet.result ?? {});
      }
      return;
    }

    if (packet.method) {
      const end = SESSION_END_EVENTS[packet.method];
      if (end) {
        // Target.detachedFromTarget names the child session in params; the others arrive on it.
        const ended =
          packet.method === "Target.detachedFromTarget"
            ? (packet.params?.sessionId as string | undefined)
            : packet.sessionId;
        if (ended !== undefined) {
          this.endSession(ended, end.reason, end.permanent);
        }
      }
      const set = this.listeners.get(packet.method);
      if (set) {
        const params = packet.params ?? {};
        for (const listener of [...set]) {
          listener(params, packet.sessionId);
        }
      }
    }
  }
}
