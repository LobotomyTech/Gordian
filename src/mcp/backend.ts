import type { GordianDaemon } from "../daemon/daemon.js";
import type { TaskSpaceInfo } from "../electron/types.js";
import type { GordianRuntime, TaskSession } from "../runtime/gordian.js";
import type { GordianPage } from "../runtime/page.js";

export const DEFAULT_TASK_NAME = "mcp";
/** Headroom on top of a server-side wait so the HTTP call never times out before the server answers. */
const CONTROL_TIMEOUT_MS = 30_000;

export interface ControlResponse<T> {
  status: number;
  body: T;
}

/** HTTP JSON client for the app's loopback control API (injectable so tests can fake it). */
export interface ControlClient {
  request<T = unknown>(
    method: "GET" | "POST" | "DELETE",
    endpoint: string,
    body?: unknown,
    timeoutMs?: number
  ): Promise<ControlResponse<T>>;
}

export class ControlApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createDaemonControlClient(daemon: GordianDaemon): ControlClient {
  return {
    async request<T>(method: "GET" | "POST" | "DELETE", endpoint: string, body?: unknown, timeoutMs = 0) {
      const state = await daemon.start();
      const res = await fetch(new URL(endpoint, state.controlUrl), {
        method,
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(timeoutMs + CONTROL_TIMEOUT_MS),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      const text = await res.text();
      let parsed: unknown;
      try {
        parsed = text.trim() ? JSON.parse(text) : {};
      } catch (err) {
        throw new Error(`Control API ${method} ${endpoint} returned non-JSON (HTTP ${res.status}): ${String(err)}`);
      }
      return { status: res.status, body: parsed as T };
    }
  };
}

interface OpenTask {
  session: TaskSession;
  page: GordianPage;
}

/**
 * State shared by MCP tool calls: tasks stay open between calls (keyed by name) so element refs
 * from the last snapshot remain usable by later click/fill calls.
 */
export class GordianMcpBackend {
  private readonly tasks = new Map<string, OpenTask>();

  constructor(
    private readonly runtime: GordianRuntime | undefined,
    private readonly controlClient: ControlClient
  ) {}

  /** Calls the control API and throws a readable error on non-2xx. */
  async control<T>(method: "GET" | "POST" | "DELETE", endpoint: string, body?: unknown, timeoutMs?: number): Promise<T> {
    const res = await this.controlClient.request<T & { error?: unknown }>(method, endpoint, body, timeoutMs);
    if (res.status < 200 || res.status >= 300) {
      const detail = typeof res.body?.error === "string" ? res.body.error : `HTTP ${res.status}`;
      throw new ControlApiError(res.status, `${method} ${endpoint} failed: ${detail}`);
    }
    return res.body;
  }

  /** Returns the task's page, creating the task (and its TaskSpace) when needed. */
  async openTask(name: string, options: { profileId?: string; isolated?: boolean } = {}): Promise<GordianPage> {
    const existing = this.tasks.get(name);
    if (existing) {
      return existing.page;
    }
    const runtime = this.requireRuntime();
    const session = await runtime.createTask({
      name,
      activate: false,
      ...(options.profileId !== undefined ? { profileId: options.profileId } : {}),
      ...(options.isolated !== undefined ? { isolated: options.isolated } : {})
    });
    const page = session.pages()[0];
    if (!page) {
      throw new Error(`Task "${name}" has no tab to drive.`);
    }
    this.tasks.set(name, { session, page });
    return page;
  }

  /** Page for a task opened earlier in this session, or a live task of the same name in the app. */
  async page(name: string): Promise<GordianPage> {
    const existing = this.tasks.get(name);
    if (existing) {
      return existing.page;
    }
    if (!(await this.findTaskSpace(name))) {
      throw new Error(`No open task "${name}". Call browser_open with task "${name}" first.`);
    }
    return this.openTask(name);
  }

  tabIdFor(name: string): string | undefined {
    const task = this.tasks.get(name);
    return task ? task.session.getTabId(task.page.label) : undefined;
  }

  async findTaskSpace(name: string): Promise<TaskSpaceInfo | undefined> {
    const res = await this.controlClient.request<{ taskSpace?: TaskSpaceInfo; error?: string }>(
      "GET",
      `/v1/taskspaces/${encodeURIComponent(name)}`
    );
    if (res.status === 404) {
      return undefined;
    }
    if (res.status !== 200 || !res.body.taskSpace) {
      throw new ControlApiError(res.status, res.body.error ?? `Failed to look up task "${name}"`);
    }
    return res.body.taskSpace;
  }

  async requireSpaceId(name: string): Promise<string> {
    const space = await this.findTaskSpace(name);
    if (!space) {
      throw new Error(`No task named "${name}".`);
    }
    return space.spaceId;
  }

  async finishTask(name: string): Promise<void> {
    this.tasks.delete(name);
    await this.control("DELETE", `/v1/taskspaces/${encodeURIComponent(name)}`);
  }

  private requireRuntime(): GordianRuntime {
    if (!this.runtime) {
      throw new Error("Browser runtime is not available in this server.");
    }
    return this.runtime;
  }
}
