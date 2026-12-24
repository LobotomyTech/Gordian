import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { handleApprovalRoute } from "./approval-routes.js";
import type { GordianBrowserEngine } from "./browser-engine.js";
import type { ImportRequest } from "./contracts.js";
import { checkChromeDataAccess, type AccessGuideApi } from "./disk-access.js";
import { ImportServiceError } from "./import-service.js";
import { DEFAULT_PROFILE_ID } from "./profile-manager.js";
import type { CreateTabParams, CreateTaskSpaceParams, TaskOwnership } from "./types.js";

export interface ControlServerOptions {
  engine: GordianBrowserEngine;
  host?: string;
  port?: number;
  stateDir: string;
  cdpPort: number;
  webSocketDebuggerUrl: string;
  /** Full Disk Access guide; absent in setups without a window. */
  accessGuide?: AccessGuideApi;
  onQuitRequested: () => void;
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    return {} as T;
  }
  return JSON.parse(text) as T;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

export class GordianControlServer {
  private readonly options: ControlServerOptions;
  private server: http.Server | undefined;
  private boundPort = 0;

  constructor(options: ControlServerOptions) {
    this.options = options;
  }

  get port(): number {
    return this.boundPort;
  }

  get baseUrl(): string {
    const host = this.options.host ?? "127.0.0.1";
    return `http://${host}:${this.boundPort}`;
  }

  async start(): Promise<string> {
    if (this.server) {
      return this.baseUrl;
    }
    const host = this.options.host ?? "127.0.0.1";
    const desiredPort = this.options.port ?? 0;

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(desiredPort, host, () => {
        this.server!.off("error", reject);
        const addr = this.server!.address() as AddressInfo;
        this.boundPort = addr.port;
        resolve();
      });
    });

    this.options.engine.setControlUrl(this.baseUrl);
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    if (!this.server) {
      return;
    }
    const srv = this.server;
    this.server = undefined;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const parsed = new URL(req.url ?? "/", this.baseUrl);
    const pathname = parsed.pathname;
    const engine = this.options.engine;

    try {
      if (method === "GET" && pathname === "/v1/health") {
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          engine: "electron",
          chromiumVersion: process.versions.chrome,
          electronVersion: process.versions.electron,
          cdpPort: this.options.cdpPort,
          webSocketDebuggerUrl: this.options.webSocketDebuggerUrl,
          controlUrl: this.baseUrl,
          stateDir: this.options.stateDir
        });
        return;
      }

      if (method === "GET" && pathname === "/v1/state") {
        sendJson(res, 200, engine.getStateSnapshot());
        return;
      }

      if (method === "GET" && pathname === "/v1/profiles") {
        sendJson(res, 200, {
          activeProfileId: engine.profiles.getActiveProfileId(),
          profiles: engine.profiles.list()
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/profiles") {
        const body = await readJsonBody<{ name?: string; id?: string; switch?: boolean }>(req);
        const name = body.name ?? body.id;
        if (!name) {
          sendJson(res, 400, { error: "Missing required field: name" });
          return;
        }
        const profile = await engine.createProfile(name, body.switch ?? false);
        sendJson(res, 201, { profile, state: engine.getStateSnapshot() });
        return;
      }

      if (method === "POST" && pathname === "/v1/profiles/switch") {
        const body = await readJsonBody<{ profileId?: string }>(req);
        if (!body.profileId) {
          sendJson(res, 400, { error: "Missing required field: profileId" });
          return;
        }
        const state = await engine.switchProfile(body.profileId);
        sendJson(res, 200, state);
        return;
      }

      /* ---- cli-runtime: profile deletion ---------------------------------- */
      const profileMatch = pathname.match(/^\/v1\/profiles\/([^/]+)$/);
      if (method === "DELETE" && profileMatch && profileMatch[1] !== "switch") {
        const profileId = decodeURIComponent(profileMatch[1]!);
        // Validate before the engine starts closing tabs, so a refused delete changes nothing.
        if (!engine.profiles.get(profileId)) {
          sendJson(res, 404, { error: `Profile not found: ${profileId}` });
          return;
        }
        if (profileId === DEFAULT_PROFILE_ID || engine.profiles.list().length <= 1) {
          sendJson(res, 409, { error: `Profile "${profileId}" cannot be deleted: it is the default or last remaining profile.` });
          return;
        }
        sendJson(res, 200, await engine.deleteProfile(profileId));
        return;
      }
      /* ---- end cli-runtime ------------------------------------------------ */

      if (method === "GET" && pathname === "/v1/taskspaces") {
        const state = engine.getStateSnapshot();
        sendJson(res, 200, {
          activeSpaceId: state.activeSpaceId,
          taskSpaces: state.taskSpaces
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/taskspaces") {
        const body = await readJsonBody<CreateTaskSpaceParams>(req);
        const result = await engine.createOrGetTaskSpace(body);
        sendJson(res, 201, result);
        return;
      }

      const spaceMatch = pathname.match(/^\/v1\/taskspaces\/([^/]+)(?:\/([^/]+))?$/);
      if (spaceMatch) {
        const idOrName = decodeURIComponent(spaceMatch[1]!);
        const action = spaceMatch[2];

        if (method === "GET" && !action) {
          const taskSpace = engine.findTaskSpace(idOrName);
          if (!taskSpace) {
            sendJson(res, 404, { error: `TaskSpace not found: ${idOrName}` });
            return;
          }
          sendJson(res, 200, {
            taskSpace,
            tabs: engine.listTabs({ spaceId: taskSpace.spaceId })
          });
          return;
        }

        if (method === "DELETE" && !action) {
          if (!engine.findTaskSpace(idOrName)) {
            sendJson(res, 404, { error: `TaskSpace not found: ${idOrName}` });
            return;
          }
          await engine.closeTaskSpace(idOrName);
          sendJson(res, 200, { closed: idOrName });
          return;
        }

        if (method === "POST" && action === "activate") {
          const state = engine.selectTaskSpace(idOrName);
          sendJson(res, 200, state);
          return;
        }

        if (method === "POST" && action === "ownership") {
          const body = await readJsonBody<{ ownership?: TaskOwnership }>(req);
          if (body.ownership !== "agent" && body.ownership !== "human") {
            sendJson(res, 400, { error: 'ownership must be "agent" or "human"' });
            return;
          }
          const taskSpace = engine.setTaskOwnership(idOrName, body.ownership);
          sendJson(res, 200, { taskSpace });
          return;
        }
      }

      if (method === "GET" && pathname === "/v1/tabs") {
        const spaceId = parsed.searchParams.get("spaceId") ?? undefined;
        const profileId = parsed.searchParams.get("profileId") ?? undefined;
        sendJson(res, 200, {
          activeTabId: engine.getActiveTabId(),
          tabs: engine.listTabs({
            ...(spaceId !== undefined ? { spaceId } : {}),
            ...(profileId !== undefined ? { profileId } : {})
          })
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/tabs") {
        const body = await readJsonBody<CreateTabParams>(req);
        const tab = await engine.createTab(body);
        sendJson(res, 201, { tab });
        return;
      }

      const tabMatch = pathname.match(/^\/v1\/tabs\/([^/]+)(?:\/([^/]+))?$/);
      if (tabMatch) {
        const tabId = decodeURIComponent(tabMatch[1]!);
        const action = tabMatch[2];

        if (method === "GET" && !action) {
          const tab = engine.getTabInfo(tabId);
          if (!tab) {
            sendJson(res, 404, { error: `Tab not found: ${tabId}` });
            return;
          }
          sendJson(res, 200, { tab });
          return;
        }

        if (method === "DELETE" && !action) {
          const state = await engine.closeTab(tabId);
          sendJson(res, 200, { closedTabId: tabId, activeTabId: state.activeTabId });
          return;
        }

        if (method === "POST" && action === "activate") {
          const state = engine.activateTab(tabId);
          sendJson(res, 200, state);
          return;
        }

        if (method === "POST" && action === "navigate") {
          const body = await readJsonBody<{ url?: string }>(req);
          if (!body.url) {
            sendJson(res, 400, { error: "Missing required field: url" });
            return;
          }
          const tab = await engine.navigateTab(tabId, body.url);
          sendJson(res, 200, { tab });
          return;
        }

        if (method === "POST" && action === "back") {
          engine.goBack(tabId);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === "POST" && action === "forward") {
          engine.goForward(tabId);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === "POST" && action === "reload") {
          engine.reloadTab(tabId);
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      /* ---- access guide: Full Disk Access needed to import from Chrome ---- */
      if (method === "GET" && pathname === "/v1/permissions") {
        const guide = this.options.accessGuide;
        sendJson(res, 200, guide ? await guide.status() : { chromeData: await checkChromeDataAccess(), guideOpen: false });
        return;
      }
      if (method === "POST" && pathname === "/v1/permissions/guide") {
        const result = this.options.accessGuide
          ? await this.options.accessGuide.open()
          : { opened: false, reason: "This Gordian build has no setup guide." };
        const ok = result.opened || result.alreadyAllowed === true;
        sendJson(res, ok ? 200 : 409, ok ? result : { ...result, error: result.reason });
        return;
      }

      /* ---- mcp-background: background mode + window visibility ---- */
      if (pathname === "/v1/background" && (method === "GET" || method === "POST")) {
        if (method === "POST") {
          const body = await readJsonBody<{ runInBackground?: unknown }>(req);
          if (typeof body.runInBackground !== "boolean") {
            sendJson(res, 400, { error: "runInBackground must be a boolean" });
            return;
          }
          await engine.background.set({ runInBackground: body.runInBackground });
        }
        sendJson(res, 200, engine.background.get());
        return;
      }

      if (pathname === "/v1/window" && (method === "GET" || method === "POST")) {
        const win = engine.getWindow();
        if (!win || win.isDestroyed()) {
          sendJson(res, 409, { error: "Browser window is not available" });
          return;
        }
        if (method === "POST") {
          const body = await readJsonBody<{ state?: unknown }>(req);
          if (body.state === "hidden") win.hide();
          else if (body.state === "minimized") win.minimize();
          // "shown" restores without activating; only /v1/window/focus may take focus.
          else if (body.state === "shown") win.showInactive();
          // Same as the window's close button: hides in background mode, otherwise quits.
          else if (body.state === "closed") {
            sendJson(res, 200, { closing: true });
            setImmediate(() => win.close());
            return;
          } else {
            sendJson(res, 400, { error: 'state must be "hidden", "minimized", "shown" or "closed"' });
            return;
          }
        }
        sendJson(res, 200, {
          visible: win.isVisible(),
          minimized: win.isMinimized(),
          focused: win.isFocused(),
          powerBlockerActive: engine.background.isPowerBlockerActive()
        });
        return;
      }
      /* ---- end mcp-background ---- */

      if (method === "POST" && pathname === "/v1/window/focus") {
        engine.focusWindow();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && pathname === "/v1/app/quit") {
        sendJson(res, 200, { quitting: true });
        setTimeout(() => this.options.onQuitRequested(), 30);
        return;
      }

      // approvals workstream: /v1/approvals*, /v1/policy, /v1/downloads
      const approvalRoute = await handleApprovalRoute(engine, method, pathname, parsed.searchParams, () =>
        readJsonBody(req)
      );
      if (approvalRoute) {
        sendJson(res, approvalRoute.status, approvalRoute.body);
        return;
      }

      // chrome-import workstream: /v1/import*, /v1/profiles/:id/logins|extensions, fill-login
      if (await this.handleImportRoute(method, pathname, parsed.searchParams, req, res)) {
        return;
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: message });
    }
  }

  /* ---------------- chrome-import workstream: import + saved-login routes ---------------- */
  private async handleImportRoute(
    method: string,
    pathname: string,
    query: URLSearchParams,
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<boolean> {
    const importer = this.options.engine.importer;
    try {
      if (method === "GET" && pathname === "/v1/import/sources") {
        sendJson(res, 200, { sources: await importer.listSourceProfiles() });
        return true;
      }
      if (method === "POST" && pathname === "/v1/import") {
        const body = await readJsonBody<ImportRequest>(req);
        sendJson(res, 200, await importer.importFromChrome(body));
        return true;
      }
      const profileMatch = pathname.match(/^\/v1\/profiles\/([^/]+)\/(logins|extensions)$/);
      if (method === "GET" && profileMatch) {
        const profileId = decodeURIComponent(profileMatch[1]!);
        if (profileMatch[2] === "extensions") {
          sendJson(res, 200, { extensions: importer.listExtensions(profileId) });
          return true;
        }
        const origin = query.get("origin") ?? undefined;
        sendJson(res, 200, { logins: await importer.listSavedLogins(profileId, origin) });
        return true;
      }
      const fillMatch = pathname.match(/^\/v1\/tabs\/([^/]+)\/fill-login$/);
      if (method === "POST" && fillMatch) {
        const body = await readJsonBody<{ username?: string }>(req);
        const options = typeof body.username === "string" ? { username: body.username } : {};
        sendJson(res, 200, await importer.fillSavedLogin(decodeURIComponent(fillMatch[1]!), options));
        return true;
      }
      return false;
    } catch (err) {
      if (err instanceof ImportServiceError) {
        sendJson(res, err.status, { error: err.message });
        return true;
      }
      throw err;
    }
  }
}
