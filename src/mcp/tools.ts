import type { GordianPage } from "../runtime/page.js";
import { ControlApiError, DEFAULT_TASK_NAME, type GordianMcpBackend } from "./backend.js";
import type { ObjectSchema, PropertySchema, ToolArgs, ToolDefinition, ToolResult } from "./server.js";

const DEFAULT_WAIT_TIMEOUT_MS = 15_000;
const HTTP_REQUEST_TIMEOUT = 408;
const APPROVAL_KINDS = [
  "download",
  "permission",
  "dialog",
  "file-chooser",
  "basic-auth",
  "certificate",
  "beforeunload",
  "external-protocol",
  "print",
  "device",
  "client-certificate"
] as const;

const taskProp: PropertySchema = {
  type: "string",
  description: `Task name. A task is a private set of tabs that persists between calls. Default "${DEFAULT_TASK_NAME}".`
};
const targetProp: PropertySchema = {
  type: "string",
  description:
    'Element to act on: a ref from the latest browser_snapshot (e.g. "@e12"), a CSS selector, "text=Sign in", or "loc=role:button Submit".'
};

function schema(properties: Record<string, PropertySchema>, required: readonly string[] = []): ObjectSchema {
  return { type: "object", properties, ...(required.length > 0 ? { required } : {}) };
}

function str(args: ToolArgs, key: string): string {
  return args[key] as string;
}

function optStr(args: ToolArgs, key: string): string | undefined {
  return args[key] as string | undefined;
}

function taskOf(args: ToolArgs): string {
  return optStr(args, "task") ?? DEFAULT_TASK_NAME;
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function isRefLike(target: string): boolean {
  return target.startsWith("@") || /^e\d+$/.test(target) || /^ref=e?\d+$/.test(target);
}

/** Refs need a snapshot to resolve against; take one if the page has none yet. */
async function ensureRefs(page: GordianPage, target: string): Promise<void> {
  if (isRefLike(target) && !page.getLastSnapshot()) {
    await page.snapshot();
  }
}

type PageAction = (page: GordianPage, args: ToolArgs) => Promise<ToolResult | string>;

function pageTool(
  backend: GordianMcpBackend,
  name: string,
  description: string,
  properties: Record<string, PropertySchema>,
  required: readonly string[],
  action: PageAction
): ToolDefinition {
  return {
    name,
    description,
    inputSchema: schema({ ...properties, task: taskProp }, required),
    handler: async (args) => {
      const page = await backend.page(taskOf(args));
      const target = optStr(args, "target");
      if (target !== undefined) {
        await ensureRefs(page, target);
      }
      return action(page, args);
    }
  };
}

async function waitFor(page: GordianPage, args: ToolArgs): Promise<string> {
  const timeoutMs = (args.timeoutMs as number | undefined) ?? DEFAULT_WAIT_TIMEOUT_MS;
  const selector = optStr(args, "selector");
  const url = optStr(args, "url");
  const text = optStr(args, "text");
  if (selector !== undefined) {
    await page.waitForSelector(selector, { timeoutMs, state: "visible" });
    return `Element is visible: ${selector}`;
  }
  if (url !== undefined) {
    return `Page URL is now ${await page.waitForURL(url, timeoutMs)}`;
  }
  if (text !== undefined) {
    await page.waitForFunction(
      (needle: string) => (document.body?.innerText ?? "").includes(needle),
      text,
      { timeoutMs }
    );
    return `Page shows text: ${text}`;
  }
  throw new Error("Provide one of selector, url or text.");
}

function browserTools(backend: GordianMcpBackend): ToolDefinition[] {
  return [
    {
      name: "browser_open",
      description:
        "Open a URL in a task's tab (creating the task on first use) and return an accessibility snapshot with element refs. Runs in the background without taking focus.",
      inputSchema: schema(
        {
          url: { type: "string", description: "Absolute URL to load." },
          task: taskProp,
          profile: { type: "string", description: "Profile whose logins the new task uses. Only applies when the task is created." },
          isolated: { type: "boolean", description: "Start the new task with empty cookies and storage." }
        },
        ["url"]
      ),
      handler: async (args) => {
        const profile = optStr(args, "profile");
        const page = await backend.openTask(taskOf(args), {
          ...(profile !== undefined ? { profileId: profile } : {}),
          ...(args.isolated !== undefined ? { isolated: args.isolated as boolean } : {})
        });
        await page.goto(str(args, "url"));
        return (await page.snapshot()).formatText();
      }
    },
    pageTool(backend, "browser_snapshot", "Return the accessibility tree of the current page with element refs (@eN) for later actions.", {
      scope: { type: "string", enum: ["viewport", "full_page"], description: 'Default "viewport".' }
    }, [], async (page, args) => {
      const scope = (optStr(args, "scope") ?? "viewport") as "viewport" | "full_page";
      return (await page.snapshot({ scope })).formatText();
    }),
    pageTool(backend, "browser_click", "Click an element.", { target: targetProp }, ["target"], async (page, args) => {
      await page.click(str(args, "target"));
      return `Clicked ${str(args, "target")}`;
    }),
    pageTool(backend, "browser_check", "Check a checkbox, radio button or switch. Does nothing if it is already checked.", { target: targetProp }, ["target"], async (page, args) => {
      await page.check(str(args, "target"));
      return `Checked ${str(args, "target")}`;
    }),
    pageTool(backend, "browser_uncheck", "Uncheck a checkbox or switch. Does nothing if it is already unchecked.", { target: targetProp }, ["target"], async (page, args) => {
      await page.uncheck(str(args, "target"));
      return `Unchecked ${str(args, "target")}`;
    }),
    pageTool(backend, "browser_fill", "Replace the value of an input, textarea or contenteditable element.", {
      target: targetProp,
      text: { type: "string", description: "New value." }
    }, ["target", "text"], async (page, args) => {
      await page.fill(str(args, "target"), str(args, "text"));
      return `Filled ${str(args, "target")}`;
    }),
    pageTool(backend, "browser_type", "Type text key by key into an element, keeping its current value.", {
      target: targetProp,
      text: { type: "string", description: "Text to type." }
    }, ["target", "text"], async (page, args) => {
      await page.type(str(args, "target"), str(args, "text"));
      return `Typed into ${str(args, "target")}`;
    }),
    pageTool(backend, "browser_press", 'Press a key such as "Enter", "Tab", "Escape" or "Control+A", optionally on an element.', {
      key: { type: "string", description: "Key or chord." },
      target: targetProp
    }, ["key"], async (page, args) => {
      await page.press(str(args, "key"), optStr(args, "target"));
      return `Pressed ${str(args, "key")}`;
    }),
    pageTool(backend, "browser_select", "Select options of a <select> element by value or visible label.", {
      target: targetProp,
      values: { type: "array", items: { type: "string" }, description: "Option values or labels to select." }
    }, ["target", "values"], async (page, args) => {
      const selected = await page.selectOption(str(args, "target"), args.values as string[]);
      return `Selected: ${json(selected)}`;
    }),
    pageTool(backend, "browser_upload", "Set the files of an <input type=file> element.", {
      target: targetProp,
      files: { type: "array", items: { type: "string" }, description: "Absolute file paths." }
    }, ["target", "files"], async (page, args) => {
      await page.setInputFiles(str(args, "target"), args.files as string[]);
      return `Attached ${(args.files as string[]).length} file(s) to ${str(args, "target")}`;
    }),
    pageTool(backend, "browser_wait_for", "Wait until a selector is visible, the URL contains a string, or the page shows some text.", {
      selector: { type: "string", description: "CSS selector or locator to wait for." },
      url: { type: "string", description: "Substring the page URL must contain." },
      text: { type: "string", description: "Text the page must show." },
      timeoutMs: { type: "number", description: `Default ${DEFAULT_WAIT_TIMEOUT_MS}.` }
    }, [], waitFor),
    pageTool(backend, "browser_screenshot", "Capture a PNG screenshot of the task's page.", {
      fullPage: { type: "boolean", description: "Capture the whole scrollable page instead of the viewport." }
    }, [], async (page, args) => {
      const png = await page.screenshot({ fullPage: args.fullPage === true });
      return { content: [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }] };
    }),
    pageTool(backend, "browser_eval", "Evaluate a JavaScript expression in the page and return its JSON value. Promises are awaited.", {
      expression: { type: "string", description: "Expression, e.g. document.title" }
    }, ["expression"], async (page, args) => json(await page.evaluate(str(args, "expression")) ?? null)),
    {
      name: "login_fill",
      description: "Fill the saved login for the current page's site into its sign-in form. The password is never returned.",
      inputSchema: schema({ task: taskProp, username: { type: "string", description: "Pick this saved account." } }),
      handler: async (args) => {
        const task = taskOf(args);
        await backend.page(task);
        const tabId = backend.tabIdFor(task);
        if (!tabId) {
          throw new Error(`Task "${task}" has no tab.`);
        }
        const username = optStr(args, "username");
        return json(await backend.control("POST", `/v1/tabs/${encodeURIComponent(tabId)}/fill-login`, username !== undefined ? { username } : {}));
      }
    }
  ];
}

async function spaceQuery(backend: GordianMcpBackend, args: ToolArgs): Promise<string> {
  const task = optStr(args, "task");
  return task === undefined ? "" : `?spaceId=${encodeURIComponent(await backend.requireSpaceId(task))}`;
}

function ownershipTool(backend: GordianMcpBackend, name: string, ownership: "human" | "agent", description: string): ToolDefinition {
  return {
    name,
    description,
    inputSchema: schema({ task: { ...taskProp, description: "Task name." } }, ["task"]),
    handler: async (args) =>
      json(await backend.control("POST", `/v1/taskspaces/${encodeURIComponent(str(args, "task"))}/ownership`, { ownership }))
  };
}

async function waitForApproval(backend: GordianMcpBackend, args: ToolArgs): Promise<string> {
  const timeoutMs = args.timeoutMs as number;
  const task = optStr(args, "task");
  const kind = optStr(args, "kind");
  const body = {
    timeoutMs,
    ...(task !== undefined ? { spaceId: await backend.requireSpaceId(task) } : {}),
    ...(kind !== undefined ? { kind } : {})
  };
  try {
    return json(await backend.control("POST", "/v1/approvals/wait", body, timeoutMs));
  } catch (err) {
    if (err instanceof ControlApiError && err.status === HTTP_REQUEST_TIMEOUT) {
      return `No approval appeared within ${timeoutMs} ms.`;
    }
    throw err;
  }
}

function appTools(backend: GordianMcpBackend): ToolDefinition[] {
  const get = (endpoint: string) => async () => json(await backend.control("GET", endpoint));
  return [
    { name: "tabs_list", description: "List open tabs, optionally only those of one task.", inputSchema: schema({ task: taskProp }), handler: async (args) => {
      const task = optStr(args, "task");
      return json(await backend.control("GET", `/v1/tabs${task === undefined ? "" : `?spaceId=${encodeURIComponent(task)}`}`));
    } },
    { name: "task_list", description: "List tasks with their owner (agent or human), profile and tab count.", inputSchema: schema({}), handler: get("/v1/taskspaces") },
    { name: "task_finish", description: "Close a task and all of its tabs.", inputSchema: schema({ task: { ...taskProp, description: "Task name." } }, ["task"]), handler: async (args) => {
      await backend.finishTask(str(args, "task"));
      return `Finished task ${str(args, "task")}`;
    } },
    ownershipTool(backend, "task_handoff", "human", "Hand a task to the person at the computer (shows its tabs). Use for CAPTCHAs, SMS codes or anything needing a human; agent actions should pause until task_resume."),
    ownershipTool(backend, "task_resume", "agent", "Take a task back from the person after they finish."),
    { name: "approvals_list", description: "List pending requests that need a decision (downloads, permissions, dialogs, file choosers, sign-in prompts, certificate errors, leave-page prompts, external apps, printing, device choosers, client certificates).", inputSchema: schema({ task: taskProp }), handler: async (args) =>
      json(await backend.control("GET", `/v1/approvals${await spaceQuery(backend, args)}`)) },
    { name: "approvals_resolve", description: "Allow or deny a pending request by id.", inputSchema: schema({
      id: { type: "string", description: "Approval id from approvals_list or approvals_wait." },
      decision: { type: "string", enum: ["allow", "deny"] },
      promptText: { type: "string", description: "Answer text for a prompt() dialog." },
      files: { type: "array", items: { type: "string" }, description: "Absolute paths for a file chooser." },
      savePath: { type: "string", description: "Absolute path to save a download or a printed PDF to." },
      deviceId: { type: "string", description: "Device id from the request's devices list." },
      certificateFingerprint: { type: "string", description: "Fingerprint from the request's certificates list." },
      username: { type: "string", description: "User name for a sign-in prompt." },
      password: { type: "string", description: "Password for a sign-in prompt. Passed to the site only; never stored." }
    }, ["id", "decision"]), handler: async (args) => {
      const { id: _id, ...answer } = args;
      const body = { ...answer, by: "agent" };
      return json(await backend.control("POST", `/v1/approvals/${encodeURIComponent(str(args, "id"))}/resolve`, body));
    } },
    { name: "approvals_wait", description: "Wait until a request needing a decision appears, then return it.", inputSchema: schema({
      task: taskProp,
      kind: { type: "string", enum: APPROVAL_KINDS },
      timeoutMs: { type: "number", description: "How long to wait." }
    }, ["timeoutMs"]), handler: (args) => waitForApproval(backend, args) },
    { name: "downloads_list", description: "List downloads with their state and saved path.", inputSchema: schema({ task: taskProp }), handler: async (args) =>
      json(await backend.control("GET", `/v1/downloads${await spaceQuery(backend, args)}`)) },
    { name: "profiles_list", description: "List browser profiles; each keeps its own logins and cookies.", inputSchema: schema({}), handler: get("/v1/profiles") },
    { name: "background_set", description: "Turn background mode on or off. When on, closing the window keeps the browser running for agents.", inputSchema: schema({
      runInBackground: { type: "boolean" }
    }, ["runInBackground"]), handler: async (args) =>
      json(await backend.control("POST", "/v1/background", { runInBackground: args.runInBackground })) }
  ];
}

export function createGordianTools(backend: GordianMcpBackend): ToolDefinition[] {
  return [...browserTools(backend), ...appTools(backend)];
}
