import { readFile } from "node:fs/promises";
import path from "node:path";
import { protocol, type Session, type WebContents } from "electron";
import {
  INTERNAL_SCHEME,
  blocksInternalNavigation,
  getInternalHost,
  type InternalHost
} from "./internal-url.js";

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;

/**
 * Internal pages only load their own scripts/styles, never talk to the network and can never be
 * framed by a web page (prevents clickjacking of Allow / Delete buttons).
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'"
].join("; ");

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8"
};

interface InternalSite {
  /** Document served for every path that is not an asset (enables `/import`-style routes). */
  document: string;
  assets: readonly string[];
}

const SITES: Record<InternalHost, InternalSite> = {
  newtab: { document: "newtab.html", assets: ["newtab.css", "newtab.js"] },
  settings: { document: "settings.html", assets: ["settings.css", "settings.js"] }
};

const installedSessions = new WeakSet<Session>();

/** Must run before `app.ready`: lets `gordian://` behave like an https origin. */
export function registerInternalScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: INTERNAL_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false }
    }
  ]);
}

function resolveFile(requestUrl: string): string | undefined {
  const host = getInternalHost(requestUrl);
  if (!host) {
    return undefined;
  }
  const site = SITES[host];
  const fileName = new URL(requestUrl).pathname.replace(/^\/+/, "");
  return site.assets.includes(fileName) ? fileName : site.document;
}

async function serveInternalRequest(rendererDir: string, request: Request): Promise<Response> {
  const fileName = resolveFile(request.url);
  if (!fileName) {
    return new Response("Page not found", {
      status: HTTP_NOT_FOUND,
      headers: { "content-type": "text/plain; charset=utf-8" }
    });
  }
  const body = await readFile(path.join(rendererDir, fileName));
  return new Response(body, {
    status: HTTP_OK,
    headers: {
      "content-type": CONTENT_TYPES[path.extname(fileName)] ?? "application/octet-stream",
      "content-security-policy": CONTENT_SECURITY_POLICY,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store"
    }
  });
}

/** Serves internal pages inside one profile / TaskSpace session. Idempotent per session. */
export function installInternalPages(ses: Session, rendererDir: string): void {
  if (installedSessions.has(ses)) {
    return;
  }
  installedSessions.add(ses);
  ses.protocol.handle(INTERNAL_SCHEME, async (request) => {
    try {
      return await serveInternalRequest(rendererDir, request);
    } catch (err) {
      console.error(`[gordian] failed to serve ${request.url}:`, err);
      return new Response("Page failed to load", { status: 500 });
    }
  });
}

export function guardInternalNavigation(wc: WebContents): void {
  wc.on("will-navigate", (event) => {
    if (blocksInternalNavigation(wc.getURL(), event.url)) {
      event.preventDefault();
    }
  });
}
