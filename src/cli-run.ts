import { rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { GordianDaemon } from "./daemon/daemon.js";
import type { TabInfo, TaskSpaceInfo } from "./electron/types.js";
import { GordianRuntime, type CreateTaskOptions, type TaskSession } from "./runtime/gordian.js";
import { warn } from "./runtime/timeouts.js";

/** Globals a `gordian run` script sees; restored after the round so in-process callers stay clean. */
const SCRIPT_GLOBALS = [
  "runtime",
  "createTaskSpace",
  "useTaskSpace",
  "listTaskSpaces",
  "claimTaskSpace",
  "takeOverTaskSpace",
  "taskSpace",
  "listTasks"
] as const;

type ScriptGlobals = Record<(typeof SCRIPT_GLOBALS)[number], unknown>;

function buildScriptGlobals(runtime: GordianRuntime, used: Map<string, TaskSession>): ScriptGlobals {
  const remember = (session: TaskSession): TaskSession => {
    used.set(session.spaceId, session);
    return session;
  };
  const setOwnership = async (name: string, ownership: "agent" | "human"): Promise<TaskSpaceInfo> => {
    const res = await runtime.daemon.controlRequest<{ taskSpace: TaskSpaceInfo }>(
      "POST",
      `/v1/taskspaces/${encodeURIComponent(name)}/ownership`,
      { ownership }
    );
    return res.taskSpace;
  };
  // Re-running a round must not fail on a space the previous round created, so create reuses.
  // Spaces open in the background unless the script passes activate: true.
  const createTaskSpace = async (
    nameOrOpts?: string | CreateTaskOptions,
    opts: CreateTaskOptions = {}
  ): Promise<TaskSession> => {
    const merged: CreateTaskOptions =
      typeof nameOrOpts === "string" ? { ...opts, name: nameOrOpts } : { ...nameOrOpts };
    return remember(await runtime.createTask({ reuse: true, ...merged }));
  };
  return {
    runtime,
    createTaskSpace,
    taskSpace: createTaskSpace,
    useTaskSpace: async (name: string) => remember(await runtime.attachTask(name)),
    listTaskSpaces: () => runtime.listTaskSpaces(),
    claimTaskSpace: (name: string) => setOwnership(name, "agent"),
    takeOverTaskSpace: (name: string) => setOwnership(name, "human"),
    listTasks: () => runtime.listTasks()
  };
}

/** One line per space touched this round: `[ "name" ready: p1 "Title", p2 "Title" ]`. */
async function summarizeSpaces(daemon: GordianDaemon, used: Map<string, TaskSession>): Promise<string[]> {
  const lines: string[] = [];
  for (const session of used.values()) {
    if (session.isFinished) {
      lines.push(`[ "${session.name}" closed ]`);
      continue;
    }
    const { tabs } = await daemon.controlRequest<{ tabs: TabInfo[] }>(
      "GET",
      `/v1/tabs?spaceId=${encodeURIComponent(session.spaceId)}`
    );
    const pages = tabs.map((t) => `${t.label} ${JSON.stringify(t.title || t.url)}`).join(", ");
    lines.push(`[ "${session.name}" ready: ${pages || "no pages"} ]`);
  }
  return lines;
}

/**
 * Runs one agent script round. Task spaces and their pages outlive the round; only
 * `task.finish()` closes them, so the next `gordian run` can `useTaskSpace(name)`.
 */
export async function runCliNodeScript(options: {
  daemon: GordianDaemon;
  code?: string;
  scriptPath?: string;
}): Promise<number> {
  const runtime = new GordianRuntime({ daemon: options.daemon, enableTakeoverServer: false });
  await runtime.start();

  const used = new Map<string, TaskSession>();
  const scope = globalThis as Record<string, unknown>;
  const previous = Object.fromEntries(SCRIPT_GLOBALS.map((key) => [key, scope[key]]));
  Object.assign(scope, buildScriptGlobals(runtime, used));

  let tempFile: string | undefined;
  let scriptFailed = false;
  try {
    let targetFile = options.scriptPath ? path.resolve(options.scriptPath) : undefined;
    if (!targetFile) {
      tempFile = path.join(os.tmpdir(), `gordian-run-${process.pid}-${Date.now()}.mjs`);
      await writeFile(tempFile, options.code ?? "", "utf8");
      targetFile = tempFile;
    }
    await import(`${pathToFileURL(targetFile).href}?t=${Date.now()}`);
    return 0;
  } catch (err) {
    scriptFailed = true;
    throw err;
  } finally {
    Object.assign(scope, previous);
    if (tempFile) {
      await rm(tempFile, { force: true }).catch((err: unknown) => warn("Could not remove temp script", err));
    }
    try {
      const lines = await summarizeSpaces(options.daemon, used);
      for (const line of lines) console.log(line);
    } catch (err) {
      // Do not mask the script's own error with a summary failure.
      if (!scriptFailed) throw err;
      warn("Could not summarize task spaces", err);
    } finally {
      await runtime.disconnect();
    }
  }
}
