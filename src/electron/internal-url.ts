/**
 * Pure helpers for the privileged `gordian://` scheme. Kept free of Electron imports so the
 * security checks can be unit tested under plain Node.
 */

export const INTERNAL_SCHEME = "gordian";
export const INTERNAL_PROTOCOL = `${INTERNAL_SCHEME}:`;
export const NEWTAB_URL = `${INTERNAL_SCHEME}://newtab`;
export const SETTINGS_URL = `${INTERNAL_SCHEME}://settings`;

/** Hosts that have a page behind them; anything else is a 404. */
export type InternalHost = "newtab" | "settings";
export const INTERNAL_HOSTS: readonly InternalHost[] = ["newtab", "settings"];

function parseUrl(raw: string | null | undefined): URL | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    return new URL(raw);
  } catch {
    // Unparseable URLs are never internal; callers treat `undefined` as "not trusted".
    return undefined;
  }
}

export function isInternalUrl(raw: string | null | undefined): boolean {
  return parseUrl(raw)?.protocol === INTERNAL_PROTOCOL;
}

/** Returns the internal host of `raw`, or undefined when it is not one of our pages. */
export function getInternalHost(raw: string | null | undefined): InternalHost | undefined {
  const url = parseUrl(raw);
  if (!url || url.protocol !== INTERNAL_PROTOCOL) {
    return undefined;
  }
  return INTERNAL_HOSTS.find((host) => host === url.hostname);
}

/**
 * Chromium canonicalises standard-scheme URLs to `gordian://newtab/`; the omnibox shows the
 * short form users typed, the way Chrome shows `chrome://newtab`.
 */
export function toDisplayUrl(raw: string): string {
  const url = parseUrl(raw);
  if (url?.protocol === INTERNAL_PROTOCOL && url.pathname === "/" && !url.search && !url.hash) {
    return `${INTERNAL_SCHEME}://${url.hostname}`;
  }
  return raw;
}

/**
 * Web pages may not navigate themselves (or open popups) into internal pages, the way Chrome
 * keeps chrome:// out of reach of websites. Omnibox and agent navigations are browser initiated
 * and never pass through this check.
 */
export function blocksInternalNavigation(openerUrl: string, targetUrl: string): boolean {
  return isInternalUrl(targetUrl) && !isInternalUrl(openerUrl);
}

/** Minimal shape of an Electron `IpcMainInvokeEvent` needed for the origin check. */
export interface IpcSenderLike {
  senderFrame: { url: string; parent?: unknown } | null;
}

/**
 * True only when the IPC came from the top-level frame of an allowed internal page. The preload
 * already hides the API from other origins; this is the second, main-process line of defence.
 */
export function isTrustedInternalSender(
  event: IpcSenderLike,
  allowedHosts: readonly InternalHost[]
): boolean {
  const frame = event.senderFrame;
  if (!frame || frame.parent) {
    return false;
  }
  const host = getInternalHost(frame.url);
  return host !== undefined && allowedHosts.includes(host);
}
