import { APPROVAL_KINDS, ApprovalError } from "./approvals.js";
import type { GordianBrowserEngine } from "./browser-engine.js";
import type { ApprovalDecision, ApprovalKind, ApprovalPolicy } from "./contracts.js";

const DEFAULT_WAIT_MS = 30_000;
const MAX_WAIT_MS = 10 * 60_000;

export interface RouteResult {
  status: number;
  body: unknown;
}

type ResolveBody = ApprovalDecision & { by?: "agent" | "human" };
type WaitBody = { spaceId?: string; tabId?: string; kind?: ApprovalKind; timeoutMs?: number };

function ok(body: unknown): RouteResult {
  return { status: 200, body };
}

/** Accepts TaskSpace names as well as ids, like the other control routes. */
function spaceFilter(engine: GordianBrowserEngine, spaceId: string | null | undefined): { spaceId?: string } {
  if (!spaceId) {
    return {};
  }
  return { spaceId: engine.findTaskSpace(spaceId)?.spaceId ?? spaceId };
}

function listFilter(engine: GordianBrowserEngine, query: URLSearchParams): { spaceId?: string; tabId?: string } {
  const tabId = query.get("tabId");
  return { ...spaceFilter(engine, query.get("spaceId")), ...(tabId ? { tabId } : {}) };
}

async function waitRoute(engine: GordianBrowserEngine, body: WaitBody): Promise<RouteResult> {
  if (body.kind !== undefined && !APPROVAL_KINDS.includes(body.kind)) {
    throw new ApprovalError(400, `Unknown approval kind: ${String(body.kind)}`);
  }
  const timeoutMs = Math.min(Math.max(0, Number(body.timeoutMs ?? DEFAULT_WAIT_MS)), MAX_WAIT_MS);
  const approval = await engine.approvals.waitFor(
    {
      ...spaceFilter(engine, body.spaceId),
      ...(body.tabId ? { tabId: body.tabId } : {}),
      ...(body.kind ? { kind: body.kind } : {})
    },
    timeoutMs
  );
  return ok({ approval });
}

function resolveRoute(engine: GordianBrowserEngine, id: string, body: ResolveBody): RouteResult {
  const { by = "agent", ...decision } = body;
  if (by !== "agent" && by !== "human") {
    throw new ApprovalError(400, 'by must be "agent" or "human"');
  }
  return ok({ approval: engine.approvals.resolve(id, decision, by) });
}

async function dispatch(
  engine: GordianBrowserEngine,
  method: string,
  pathname: string,
  query: URLSearchParams,
  readBody: () => Promise<unknown>
): Promise<RouteResult | undefined> {
  if (method === "GET" && pathname === "/v1/approvals") {
    return ok({ approvals: engine.approvals.list(listFilter(engine, query)) });
  }
  if (method === "GET" && pathname === "/v1/approvals/history") {
    const limit = query.get("limit");
    return ok({ history: engine.approvals.history(limit ? Number.parseInt(limit, 10) : undefined) });
  }
  if (method === "POST" && pathname === "/v1/approvals/wait") {
    return waitRoute(engine, (await readBody()) as WaitBody);
  }
  const resolveMatch = pathname.match(/^\/v1\/approvals\/([^/]+)\/resolve$/);
  if (method === "POST" && resolveMatch) {
    return resolveRoute(engine, decodeURIComponent(resolveMatch[1]!), (await readBody()) as ResolveBody);
  }
  if (method === "GET" && pathname === "/v1/policy") {
    return ok(engine.approvals.getPolicy());
  }
  if (method === "POST" && pathname === "/v1/policy") {
    return ok(await engine.approvals.setPolicy((await readBody()) as Partial<ApprovalPolicy>));
  }
  if (method === "GET" && pathname === "/v1/downloads") {
    return ok({ downloads: engine.listDownloads(listFilter(engine, query)) });
  }
  return undefined;
}

/** Control API for the approvals workstream; returns undefined for routes it does not own. */
export async function handleApprovalRoute(
  engine: GordianBrowserEngine,
  method: string,
  pathname: string,
  query: URLSearchParams,
  readBody: () => Promise<unknown>
): Promise<RouteResult | undefined> {
  try {
    return await dispatch(engine, method, pathname, query, readBody);
  } catch (err) {
    if (err instanceof ApprovalError) {
      return { status: err.status, body: { error: err.message } };
    }
    if (err instanceof SyntaxError) {
      return { status: 400, body: { error: `Invalid JSON body: ${err.message}` } };
    }
    throw err;
  }
}
