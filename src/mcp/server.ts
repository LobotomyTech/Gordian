import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

/**
 * Minimal Model Context Protocol server: newline-delimited JSON-RPC 2.0 over stdio, tools only.
 * Small enough to implement directly instead of pulling in an SDK dependency.
 */

export const LATEST_PROTOCOL_VERSION = "2025-06-18";
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [LATEST_PROTOCOL_VERSION, "2025-03-26"];

export const JsonRpcErrorCode = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603
} as const;

export interface PropertySchema {
  type: "string" | "number" | "boolean" | "array";
  description?: string;
  enum?: readonly string[];
  items?: { type: "string" };
}

export interface ObjectSchema {
  type: "object";
  properties: Record<string, PropertySchema>;
  required?: readonly string[];
}

export type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

export type ToolArgs = Record<string, unknown>;

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: ObjectSchema;
  handler: (args: ToolArgs) => Promise<ToolResult | string>;
}

type JsonRpcId = string | number | null;

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string };
}

export class McpProtocolError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function matchesType(value: unknown, schema: PropertySchema): boolean {
  switch (schema.type) {
    case "array":
      return Array.isArray(value) && value.every((item) => typeof item === "string");
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    default:
      return typeof value === schema.type;
  }
}

/** Returns a human-readable problem with `args`, or undefined when they satisfy the schema. */
export function validateArguments(schema: ObjectSchema, args: unknown): string | undefined {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return "arguments must be an object";
  }
  const record = args as ToolArgs;
  for (const key of schema.required ?? []) {
    if (record[key] === undefined) {
      return `missing required argument "${key}"`;
    }
  }
  for (const [key, value] of Object.entries(record)) {
    const prop = schema.properties[key];
    if (!prop || value === undefined) {
      continue;
    }
    if (!matchesType(value, prop)) {
      return `argument "${key}" must be of type ${prop.type}${prop.type === "array" ? " of strings" : ""}`;
    }
    if (prop.enum && !prop.enum.includes(value as string)) {
      return `argument "${key}" must be one of: ${prop.enum.join(", ")}`;
    }
  }
  return undefined;
}

export class McpServer {
  private readonly tools = new Map<string, ToolDefinition>();

  constructor(
    private readonly info: { name: string; version: string; instructions?: string },
    tools: readonly ToolDefinition[]
  ) {
    for (const tool of tools) {
      this.tools.set(tool.name, tool);
    }
  }

  /** Handles one raw JSON-RPC line. Returns the response, or undefined for notifications. */
  async handleLine(line: string): Promise<JsonRpcResponse | undefined> {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return errorResponse(null, JsonRpcErrorCode.parseError, "Parse error: invalid JSON");
    }
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      return errorResponse(null, JsonRpcErrorCode.invalidRequest, "Invalid Request: expected a single JSON-RPC object");
    }
    const { jsonrpc, id, method, params } = message as Record<string, unknown>;
    const hasId = typeof id === "string" || typeof id === "number";
    if (jsonrpc !== "2.0" || typeof method !== "string" || (id !== undefined && !hasId)) {
      return errorResponse(hasId ? id : null, JsonRpcErrorCode.invalidRequest, "Invalid Request");
    }
    if (!hasId) {
      // Notifications (initialized, cancelled, ...) never get a response.
      return undefined;
    }
    try {
      return { jsonrpc: "2.0", id, result: await this.dispatch(method, params) };
    } catch (err) {
      if (err instanceof McpProtocolError) {
        return errorResponse(id, err.code, err.message);
      }
      return errorResponse(id, JsonRpcErrorCode.internalError, errorMessage(err));
    }
  }

  private async dispatch(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "initialize":
        return this.initialize(params);
      case "ping":
        return {};
      case "tools/list":
        return {
          tools: [...this.tools.values()].map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema
          }))
        };
      case "tools/call":
        return this.callTool(params);
      default:
        throw new McpProtocolError(JsonRpcErrorCode.methodNotFound, `Method not found: ${method}`);
    }
  }

  private initialize(params: unknown): unknown {
    const requested = (params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
    if (typeof requested !== "string") {
      throw new McpProtocolError(JsonRpcErrorCode.invalidParams, "initialize requires params.protocolVersion");
    }
    return {
      protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: this.info.name, version: this.info.version },
      ...(this.info.instructions !== undefined ? { instructions: this.info.instructions } : {})
    };
  }

  private async callTool(params: unknown): Promise<ToolResult> {
    const { name, arguments: rawArgs } = (params ?? {}) as { name?: unknown; arguments?: unknown };
    if (typeof name !== "string") {
      throw new McpProtocolError(JsonRpcErrorCode.invalidParams, "tools/call requires params.name");
    }
    const tool = this.tools.get(name);
    if (!tool) {
      throw new McpProtocolError(JsonRpcErrorCode.invalidParams, `Unknown tool: ${name}`);
    }
    const args = rawArgs ?? {};
    const problem = validateArguments(tool.inputSchema, args);
    if (problem) {
      throw new McpProtocolError(JsonRpcErrorCode.invalidParams, `Invalid arguments for ${name}: ${problem}`);
    }
    try {
      const result = await tool.handler(args as ToolArgs);
      return typeof result === "string" ? { content: [{ type: "text", text: result }] } : result;
    } catch (err) {
      // Execution failures are tool results so the model can read them and recover.
      return { content: [{ type: "text", text: errorMessage(err) }], isError: true };
    }
  }

  /** Serves until `input` ends and every in-flight request has been answered. */
  async serveStdio(input: Readable = process.stdin, output: Writable = process.stdout): Promise<void> {
    const pending = new Set<Promise<void>>();
    const lines = createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) {
        continue;
      }
      // Requests run concurrently so a long approvals_wait never blocks ping or other tools.
      const job = this.handleLine(line)
        .then((response) => {
          if (response) {
            output.write(`${JSON.stringify(response)}\n`);
          }
        })
        .catch((err: unknown) => {
          console.error("[gordian-mcp] Failed to answer request:", err);
        });
      pending.add(job);
      void job.finally(() => pending.delete(job));
    }
    await Promise.all(pending);
  }
}

function errorResponse(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
