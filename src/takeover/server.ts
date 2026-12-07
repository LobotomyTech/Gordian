import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocketCdpClient } from "../cdp/client.js";
import type { TakeoverCoordinator, TakeoverTicket } from "./protocol.js";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export interface TakeoverServerOptions {
  coordinator: TakeoverCoordinator;
  getCdpClient: () => Promise<WebSocketCdpClient>;
  host?: string;
  port?: number;
  onResolve?: (ticket: TakeoverTicket) => void;
  onCancel?: (ticket: TakeoverTicket) => void;
}

interface ViewerCommand {
  type: "mouse" | "key" | "insertText" | "reload";
  action?: "move" | "down" | "up" | "click" | "wheel" | "press";
  x?: number;
  y?: number;
  button?: "left" | "right" | "middle";
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  key?: string;
  code?: string;
  text?: string;
  modifiers?: number;
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  if (len < 126) {
    return Buffer.concat([Buffer.from([0x81, len]), payload]);
  }
  if (len < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, payload]);
}

function encodeWsControlFrame(opcode: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const trimmed = payload.subarray(0, 125);
  return Buffer.concat([Buffer.from([0x80 | opcode, trimmed.length]), trimmed]);
}

function decodeWsFrames(
  buffer: Buffer,
  onFrame: (opcode: number, payload: Buffer) => void
): Buffer {
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const byte0 = buffer[offset]!;
    const byte1 = buffer[offset + 1]!;
    const opcode = byte0 & 0x0f;
    const masked = (byte1 & 0x80) !== 0;
    let payloadLen = byte1 & 0x7f;
    let headerLen = 2;

    if (payloadLen === 126) {
      if (offset + 4 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (payloadLen === 127) {
      if (offset + 10 > buffer.length) break;
      const bigLen = buffer.readBigUInt64BE(offset + 2);
      if (bigLen > 16_777_216n) {
        throw new Error("WebSocket frame exceeds 16MB limit");
      }
      payloadLen = Number(bigLen);
      headerLen = 10;
    }

    const maskLen = masked ? 4 : 0;
    const totalLen = headerLen + maskLen + payloadLen;
    if (offset + totalLen > buffer.length) {
      break;
    }

    let payload = Buffer.from(
      buffer.subarray(offset + headerLen + maskLen, offset + totalLen)
    );
    if (masked) {
      const maskKey = buffer.subarray(offset + headerLen, offset + headerLen + 4);
      for (let i = 0; i < payload.length; i += 1) {
        payload[i] = payload[i]! ^ maskKey[i % 4]!;
      }
    }

    onFrame(opcode, payload);
    offset += totalLen;
  }

  return offset > 0 ? buffer.subarray(offset) : buffer;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 65_536) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        reject(new Error("Invalid JSON request body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(JSON.stringify(body));
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(html);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Local/remote HTTP + WebSocket server that streams live target viewports via
 * CDP `Page.startScreencast` and relays mouse/keyboard input back into the
 * suspended `BrowserContext` until a human resolves or cancels the ticket.
 */
export class TakeoverServer {
  private readonly coordinator: TakeoverCoordinator;
  private readonly getCdpClient: () => Promise<WebSocketCdpClient>;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly onResolve: ((ticket: TakeoverTicket) => void) | undefined;
  private readonly onCancel: ((ticket: TakeoverTicket) => void) | undefined;
  private server: http.Server | undefined;
  private activeSockets = new Set<Duplex>();
  private boundPort: number | undefined;

  constructor(options: TakeoverServerOptions) {
    this.coordinator = options.coordinator;
    this.getCdpClient = options.getCdpClient;
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 43110;
    this.onResolve = options.onResolve;
    this.onCancel = options.onCancel;
  }

  get baseUrl(): string {
    const port = this.boundPort ?? this.requestedPort;
    return `http://${this.host}:${port}`;
  }

  async start(): Promise<string> {
    if (this.server) {
      return this.baseUrl;
    }

    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        if (!res.headersSent) {
          sendJson(res, 500, { error: message });
        }
      });
    });

    server.on("upgrade", (req, socket) => {
      void this.handleUpgrade(req, socket).catch(() => {
        socket.destroy();
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, this.host, () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    if (addr && typeof addr !== "string") {
      this.boundPort = addr.port;
    }
    this.server = server;
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    for (const socket of [...this.activeSockets]) {
      socket.destroy();
    }
    this.activeSockets.clear();
    if (!this.server) {
      return;
    }
    const srv = this.server;
    this.server = undefined;
    this.boundPort = undefined;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.baseUrl);
    const pathname = url.pathname;

    if (req.method === "GET" && (pathname === "/" || pathname === "/takeover")) {
      sendHtml(res, 200, renderIndexHtml(this.coordinator.listTickets()));
      return;
    }

    if (req.method === "GET" && pathname === "/api/tickets") {
      sendJson(res, 200, { tickets: this.coordinator.listTickets() });
      return;
    }

    const apiMatch = pathname.match(/^\/api\/tickets\/([^/]+?)(?:\/(resolve|cancel|screenshot))?$/);
    if (apiMatch) {
      const ticketId = decodeURIComponent(apiMatch[1]!);
      const action = apiMatch[2];
      const ticket = this.coordinator.getTicket(ticketId);
      if (!ticket) {
        sendJson(res, 404, { error: `Unknown takeover ticket: ${ticketId}` });
        return;
      }

      if (req.method === "GET" && !action) {
        sendJson(res, 200, ticket);
        return;
      }

      if (req.method === "GET" && action === "screenshot") {
        const png = await this.captureTargetPng(ticket.targetId);
        res.writeHead(200, {
          "content-type": "image/png",
          "cache-control": "no-store"
        });
        res.end(png);
        return;
      }

      if (req.method === "POST" && action === "resolve") {
        const body = await readJsonBody(req);
        const note = typeof body.note === "string" ? body.note : undefined;
        const resolved = this.coordinator.resumeTicket(ticketId, note);
        this.onResolve?.(resolved);
        sendJson(res, 200, resolved);
        return;
      }

      if (req.method === "POST" && action === "cancel") {
        const body = await readJsonBody(req);
        const reason = typeof body.reason === "string" ? body.reason : undefined;
        const cancelled = this.coordinator.cancelTicket(ticketId, reason);
        this.onCancel?.(cancelled);
        sendJson(res, 200, cancelled);
        return;
      }
    }

    const pageMatch = pathname.match(/^\/takeover\/([^/]+)$/);
    if (req.method === "GET" && pageMatch) {
      const ticketId = decodeURIComponent(pageMatch[1]!);
      const ticket = this.coordinator.getTicket(ticketId);
      if (!ticket) {
        sendHtml(res, 404, `<!doctype html><html><body>Ticket not found: ${escapeHtml(ticketId)}</body></html>`);
        return;
      }
      sendHtml(res, 200, renderTakeoverConsoleHtml(ticket));
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  }

  private async captureTargetPng(targetId: string): Promise<Buffer> {
    const cdp = await this.getCdpClient();
    const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true
    });
    try {
      await cdp.send("Page.enable", undefined, attached.sessionId);
      const { data } = await cdp.send<{ data: string }>(
        "Page.captureScreenshot",
        { format: "png" },
        attached.sessionId
      );
      return Buffer.from(data, "base64");
    } finally {
      await cdp
        .send("Target.detachFromTarget", { sessionId: attached.sessionId })
        .catch(() => undefined);
    }
  }

  private async handleUpgrade(req: IncomingMessage, socket: Duplex): Promise<void> {
    const url = new URL(req.url ?? "/", this.baseUrl);
    const match = url.pathname.match(/^\/ws\/takeover\/([^/]+)$/);
    const key = req.headers["sec-websocket-key"];
    if (!match || typeof key !== "string") {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    const ticketId = decodeURIComponent(match[1]!);
    const ticket = this.coordinator.getTicket(ticketId);
    if (!ticket) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash("sha1")
      .update(key + WS_MAGIC_GUID)
      .digest("base64");

    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        ""
      ].join("\r\n")
    );

    this.activeSockets.add(socket);

    const cdp = await this.getCdpClient();
    const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: ticket.targetId,
      flatten: true
    });
    const sessionId = attached.sessionId;
    await cdp.send("Page.enable", undefined, sessionId);

    const sendEvent = (payload: Record<string, unknown>) => {
      if (!socket.destroyed) {
        socket.write(encodeWsTextFrame(JSON.stringify(payload)));
      }
    };

    const onScreencastFrame = (
      params: Record<string, unknown>,
      eventSessionId?: string
    ) => {
      if (eventSessionId !== sessionId) {
        return;
      }
      const frameSessionId = params.sessionId;
      void cdp
        .send("Page.screencastFrameAck", { sessionId: frameSessionId }, sessionId)
        .catch(() => undefined);
      sendEvent({
        type: "frame",
        mimeType: "image/jpeg",
        data: params.data,
        metadata: params.metadata ?? {}
      });
    };

    cdp.on("Page.screencastFrame", onScreencastFrame);

    // Emit initial PNG frame immediately so static challenge pages render with zero paint delay.
    try {
      const initial = await cdp.send<{ data: string }>(
        "Page.captureScreenshot",
        { format: "png" },
        sessionId
      );
      const metrics = await cdp.send<{
        cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
      }>("Page.getLayoutMetrics", undefined, sessionId);
      sendEvent({
        type: "frame",
        mimeType: "image/png",
        data: initial.data,
        metadata: {
          deviceWidth: metrics.cssLayoutViewport?.clientWidth ?? 1280,
          deviceHeight: metrics.cssLayoutViewport?.clientHeight ?? 800
        }
      });
    } catch {
      // Ignore transient initial capture failure; screencast will supply next frame.
    }

    await cdp.send(
      "Page.startScreencast",
      { format: "jpeg", quality: 80, everyNthFrame: 1 },
      sessionId
    );

    let rxBuffer: Buffer = Buffer.alloc(0);
    let cleanedUp = false;

    const cleanup = () => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      this.activeSockets.delete(socket);
      cdp.off("Page.screencastFrame", onScreencastFrame);
      void cdp.send("Page.stopScreencast", undefined, sessionId).catch(() => undefined);
      void cdp
        .send("Target.detachFromTarget", { sessionId })
        .catch(() => undefined);
    };

    socket.on("data", (chunk: Buffer) => {
      try {
        rxBuffer = decodeWsFrames(Buffer.concat([rxBuffer, chunk]), (opcode, payload) => {
          if (opcode === 0x8) {
            socket.write(encodeWsControlFrame(0x8));
            socket.end();
            return;
          }
          if (opcode === 0x9) {
            socket.write(encodeWsControlFrame(0xa, payload));
            return;
          }
          if (opcode === 0x1) {
            const cmd = JSON.parse(payload.toString("utf8")) as ViewerCommand;
            void dispatchViewerCommand(cdp, sessionId, cmd).catch(() => undefined);
          }
        });
      } catch {
        socket.destroy();
      }
    });

    socket.once("close", cleanup);
    socket.once("error", cleanup);
  }
}

async function dispatchViewerCommand(
  cdp: WebSocketCdpClient,
  sessionId: string,
  cmd: ViewerCommand
): Promise<void> {
  if (cmd.type === "reload") {
    await cdp.send("Page.reload", undefined, sessionId);
    return;
  }

  if (cmd.type === "insertText" && typeof cmd.text === "string") {
    await cdp.send("Input.insertText", { text: cmd.text }, sessionId);
    return;
  }

  if (cmd.type === "mouse") {
    const x = Math.round(cmd.x ?? 0);
    const y = Math.round(cmd.y ?? 0);
    const button = cmd.button ?? "left";
    const modifiers = cmd.modifiers ?? 0;

    if (cmd.action === "move") {
      await cdp.send(
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", x, y, modifiers },
        sessionId
      );
    } else if (cmd.action === "down") {
      await cdp.send(
        "Input.dispatchMouseEvent",
        { type: "mousePressed", x, y, button, clickCount: cmd.clickCount ?? 1, modifiers },
        sessionId
      );
    } else if (cmd.action === "up") {
      await cdp.send(
        "Input.dispatchMouseEvent",
        { type: "mouseReleased", x, y, button, clickCount: cmd.clickCount ?? 1, modifiers },
        sessionId
      );
    } else if (cmd.action === "click") {
      await cdp.send(
        "Input.dispatchMouseEvent",
        { type: "mousePressed", x, y, button, clickCount: cmd.clickCount ?? 1, modifiers },
        sessionId
      );
      await cdp.send(
        "Input.dispatchMouseEvent",
        { type: "mouseReleased", x, y, button, clickCount: cmd.clickCount ?? 1, modifiers },
        sessionId
      );
    } else if (cmd.action === "wheel") {
      await cdp.send(
        "Input.dispatchMouseEvent",
        {
          type: "mouseWheel",
          x,
          y,
          deltaX: cmd.deltaX ?? 0,
          deltaY: cmd.deltaY ?? 0,
          modifiers
        },
        sessionId
      );
    }
    return;
  }

  if (cmd.type === "key" && typeof cmd.key === "string") {
    const modifiers = cmd.modifiers ?? 0;
    const base: Record<string, unknown> = {
      key: cmd.key,
      modifiers
    };
    if (cmd.code) base.code = cmd.code;
    if (cmd.text) base.text = cmd.text;

    const primaryModifier = process.platform === "darwin" ? 4 : 2;
    const editingCommands: Record<string, string> = {
      a: "selectAll",
      c: "copy",
      x: "cut",
      v: "paste",
      z: "undo"
    };
    const editCmd = modifiers === primaryModifier ? editingCommands[cmd.key.toLowerCase()] : undefined;

    if (cmd.action === "down") {
      const downParams = editCmd ? { ...base, type: "keyDown", commands: [editCmd] } : { ...base, type: "keyDown" };
      await cdp.send("Input.dispatchKeyEvent", downParams, sessionId);
    } else if (cmd.action === "up") {
      await cdp.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" }, sessionId);
    } else {
      const downParams = editCmd ? { ...base, type: "keyDown", commands: [editCmd] } : { ...base, type: "keyDown" };
      await cdp.send("Input.dispatchKeyEvent", downParams, sessionId);
      if (cmd.text && cmd.text.length === 1) {
        await cdp.send("Input.dispatchKeyEvent", { type: "char", text: cmd.text, modifiers }, sessionId);
      }
      await cdp.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" }, sessionId);
    }
  }
}

function renderIndexHtml(tickets: readonly TakeoverTicket[]): string {
  const rows =
    tickets.length === 0
      ? `<tr><td colspan="5" class="muted">No takeover tickets created yet.</td></tr>`
      : tickets
          .map(
            (t) => `<tr>
              <td class="mono"><a href="/takeover/${encodeURIComponent(t.ticketId)}">${escapeHtml(t.ticketId)}</a></td>
              <td><span class="badge badge-${escapeHtml(t.gateType)}">${escapeHtml(t.gateType)}</span></td>
              <td><span class="status status-${escapeHtml(t.status)}">${escapeHtml(t.status)}</span></td>
              <td class="mono">${escapeHtml(t.taskId)}</td>
              <td>${escapeHtml(t.reason)}</td>
            </tr>`
          )
          .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Agentium Takeover Queue</title>
<style>
  :root { color-scheme: dark; --bg: #0c0e12; --surface: #13161c; --border: #232834; --text: #e6eaf2; --muted: #8b95a7; --amber: #f59e0b; --green: #10b981; --red: #ef4444; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: var(--bg); color: var(--text); }
  header { height: 48px; border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; padding: 0 20px; background: var(--surface); }
  .brand { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; font-weight: 600; letter-spacing: 0.04em; }
  main { max-width: 1080px; margin: 28px auto; padding: 0 20px; }
  table { width: 100%; border-collapse: collapse; background: var(--surface); border: 1px solid var(--border); font-size: 13px; }
  th, td { padding: 10px 12px; text-align: left; border-bottom: 1px solid var(--border); }
  th { font-weight: 600; color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; }
  a { color: #60a5fa; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .muted { color: var(--muted); text-align: center; padding: 24px; }
  .badge, .status { display: inline-block; padding: 2px 7px; border-radius: 4px; font-family: ui-monospace, monospace; font-size: 11px; border: 1px solid var(--border); }
  .status-awaiting_human { color: var(--amber); border-color: rgba(245, 158, 11, 0.35); }
  .status-resumed { color: var(--green); border-color: rgba(16, 185, 129, 0.35); }
  .status-cancelled, .status-expired { color: var(--red); border-color: rgba(239, 68, 68, 0.35); }
</style>
</head>
<body>
  <header>
    <div class="brand">AGENTIUM // TAKEOVER QUEUE</div>
    <div class="mono muted">${tickets.length} ticket(s)</div>
  </header>
  <main>
    <table>
      <thead>
        <tr><th>Ticket</th><th>Gate</th><th>Status</th><th>Task</th><th>Reason</th></tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  </main>
</body>
</html>`;
}

function renderTakeoverConsoleHtml(ticket: TakeoverTicket): string {
  const ticketJson = JSON.stringify(ticket);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Agentium Takeover · ${escapeHtml(ticket.ticketId)}</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #0c0e12;
    --surface: #13161c;
    --surface-2: #191d26;
    --border: #252b38;
    --text: #e6eaf2;
    --muted: #8b95a7;
    --amber: #f59e0b;
    --green: #10b981;
    --red: #ef4444;
    --blue: #3b82f6;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; background: var(--bg); color: var(--text); font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  .shell { display: grid; grid-template-rows: 48px 40px 1fr; height: 100vh; }
  .topbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 0 16px; background: var(--surface); border-bottom: 1px solid var(--border); }
  .left, .right { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .brand { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; font-weight: 700; letter-spacing: 0.05em; color: var(--text); white-space: nowrap; }
  .pill { font-family: ui-monospace, monospace; font-size: 11px; padding: 2px 8px; border-radius: 4px; border: 1px solid var(--border); background: var(--surface-2); white-space: nowrap; }
  .pill-gate { color: var(--amber); border-color: rgba(245, 158, 11, 0.4); }
  .pill-live { color: var(--green); border-color: rgba(16, 185, 129, 0.4); }
  .pill-closed { color: var(--red); border-color: rgba(239, 68, 68, 0.4); }
  .reason { font-size: 12px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 0 16px; background: var(--surface-2); border-bottom: 1px solid var(--border); font-size: 12px; }
  .toolbar-group { display: flex; align-items: center; gap: 8px; }
  input[type="text"] { height: 26px; background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 4px; padding: 0 8px; font-size: 12px; outline: none; }
  input[type="text"]:focus { border-color: var(--blue); }
  button { height: 26px; padding: 0 10px; border-radius: 4px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font-size: 12px; font-weight: 500; cursor: pointer; white-space: nowrap; }
  button:hover:not(:disabled) { border-color: #3a4458; background: #1e2330; }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
  .btn-resolve { background: #0f2e24; border-color: rgba(16, 185, 129, 0.45); color: #6ee7b7; }
  .btn-resolve:hover:not(:disabled) { background: #133b2e; }
  .btn-cancel { background: #2c1418; border-color: rgba(239, 68, 68, 0.4); color: #fca5a5; }
  .btn-cancel:hover:not(:disabled) { background: #3b191f; }
  .stage { position: relative; display: flex; align-items: center; justify-content: center; overflow: auto; padding: 14px; background: #090b0e; }
  canvas { max-width: 100%; max-height: 100%; border: 1px solid var(--border); background: #000; outline: none; cursor: crosshair; }
  canvas:focus { border-color: var(--blue); }
  .hint { color: var(--muted); font-family: ui-monospace, monospace; font-size: 11px; }
</style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="left">
        <span class="brand">AGENTIUM // TAKEOVER</span>
        <span class="pill pill-gate" id="gateBadge">${escapeHtml(ticket.gateType.toUpperCase())}</span>
        <span class="pill" id="statusBadge">${escapeHtml(ticket.status)}</span>
        <span class="pill" id="wsBadge">connecting</span>
        <span class="reason" title="${escapeHtml(ticket.reason)}">${escapeHtml(ticket.reason)}</span>
      </div>
      <div class="right">
        <input id="noteInput" type="text" placeholder="Resolution note (optional)" style="width: 180px;" />
        <button id="resolveBtn" class="btn-resolve" type="button">Mark Resolved &amp; Resume</button>
        <button id="cancelBtn" class="btn-cancel" type="button">Cancel Task</button>
      </div>
    </header>
    <div class="toolbar">
      <div class="toolbar-group">
        <button id="reloadBtn" type="button">Reload Page</button>
        <input id="pasteInput" type="text" placeholder="Type/paste 2FA code or text" style="width: 210px;" />
        <button id="sendTextBtn" type="button">Send Text</button>
      </div>
      <div class="hint" id="dimsHint">Click viewport to focus · mouse, wheel &amp; keyboard forwarded live</div>
    </div>
    <main class="stage">
      <canvas id="viewport" tabindex="0" width="1280" height="800"></canvas>
    </main>
  </div>
<script>
(() => {
  const initialTicket = ${ticketJson};
  const canvas = document.getElementById("viewport");
  const ctx = canvas.getContext("2d");
  const wsBadge = document.getElementById("wsBadge");
  const statusBadge = document.getElementById("statusBadge");
  const dimsHint = document.getElementById("dimsHint");
  const resolveBtn = document.getElementById("resolveBtn");
  const cancelBtn = document.getElementById("cancelBtn");
  const reloadBtn = document.getElementById("reloadBtn");
  const noteInput = document.getElementById("noteInput");
  const pasteInput = document.getElementById("pasteInput");
  const sendTextBtn = document.getElementById("sendTextBtn");

  let viewW = 1280;
  let viewH = 800;
  let ws = null;

  function setStatus(status) {
    statusBadge.textContent = status;
    const active = status === "awaiting_human";
    resolveBtn.disabled = !active;
    cancelBtn.disabled = !active;
  }
  setStatus(initialTicket.status);

  function toViewportCoords(ev) {
    const rect = canvas.getBoundingClientRect();
    const scaleX = viewW / (rect.width || 1);
    const scaleY = viewH / (rect.height || 1);
    return {
      x: Math.max(0, Math.min(viewW, (ev.clientX - rect.left) * scaleX)),
      y: Math.max(0, Math.min(viewH, (ev.clientY - rect.top) * scaleY))
    };
  }

  function modifierMask(ev) {
    return (ev.altKey ? 1 : 0) | (ev.ctrlKey ? 2 : 0) | (ev.metaKey ? 4 : 0) | (ev.shiftKey ? 8 : 0);
  }

  function mapButton(btn) {
    if (btn === 1) return "middle";
    if (btn === 2) return "right";
    return "left";
  }

  function sendCmd(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  function connect() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(proto + "//" + location.host + "/ws/takeover/" + encodeURIComponent(initialTicket.ticketId));
    ws.onopen = () => {
      wsBadge.textContent = "live";
      wsBadge.className = "pill pill-live";
    };
    ws.onclose = () => {
      wsBadge.textContent = "disconnected";
      wsBadge.className = "pill pill-closed";
    };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === "frame" && msg.data) {
        const meta = msg.metadata || {};
        if (meta.deviceWidth && meta.deviceHeight) {
          viewW = meta.deviceWidth;
          viewH = meta.deviceHeight;
        }
        const img = new Image();
        img.onload = () => {
          if (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight) {
            canvas.width = img.naturalWidth;
            canvas.height = img.naturalHeight;
          }
          ctx.drawImage(img, 0, 0);
          dimsHint.textContent = "Viewport " + viewW + "x" + viewH + " · Click viewport to focus & interact";
        };
        img.src = "data:" + (msg.mimeType || "image/jpeg") + ";base64," + msg.data;
      }
    };
  }
  connect();

  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  canvas.addEventListener("mousemove", (e) => {
    const p = toViewportCoords(e);
    sendCmd({ type: "mouse", action: "move", x: p.x, y: p.y, modifiers: modifierMask(e) });
  });
  canvas.addEventListener("mousedown", (e) => {
    canvas.focus();
    const p = toViewportCoords(e);
    sendCmd({ type: "mouse", action: "down", x: p.x, y: p.y, button: mapButton(e.button), modifiers: modifierMask(e) });
  });
  canvas.addEventListener("mouseup", (e) => {
    const p = toViewportCoords(e);
    sendCmd({ type: "mouse", action: "up", x: p.x, y: p.y, button: mapButton(e.button), modifiers: modifierMask(e) });
  });
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const p = toViewportCoords(e);
    sendCmd({ type: "mouse", action: "wheel", x: p.x, y: p.y, deltaX: e.deltaX, deltaY: e.deltaY, modifiers: modifierMask(e) });
  }, { passive: false });

  canvas.addEventListener("keydown", (e) => {
    e.preventDefault();
    const text = e.key.length === 1 && !e.metaKey && !e.ctrlKey ? e.key : undefined;
    sendCmd({ type: "key", action: "down", key: e.key, code: e.code, text, modifiers: modifierMask(e) });
    if (text) {
      sendCmd({ type: "insertText", text });
    }
  });
  canvas.addEventListener("keyup", (e) => {
    e.preventDefault();
    sendCmd({ type: "key", action: "up", key: e.key, code: e.code, modifiers: modifierMask(e) });
  });

  reloadBtn.addEventListener("click", () => sendCmd({ type: "reload" }));
  sendTextBtn.addEventListener("click", () => {
    const txt = pasteInput.value;
    if (txt) {
      sendCmd({ type: "insertText", text: txt });
      pasteInput.value = "";
      canvas.focus();
    }
  });
  pasteInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      sendTextBtn.click();
    }
  });

  async function postAction(action, body) {
    const resp = await fetch("/api/tickets/" + encodeURIComponent(initialTicket.ticketId) + "/" + action, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    const updated = await resp.json();
    if (resp.ok) {
      setStatus(updated.status);
    }
  }

  resolveBtn.addEventListener("click", () => postAction("resolve", { note: noteInput.value || "Resolved in takeover UI" }));
  cancelBtn.addEventListener("click", () => postAction("cancel", { reason: noteInput.value || "Cancelled in takeover UI" }));
})();
</script>
</body>
</html>`;
}
