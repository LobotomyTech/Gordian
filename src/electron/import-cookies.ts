import { existsSync } from "node:fs";
import path from "node:path";
import type { Session } from "electron";
import { toElectronCookie } from "../context/chrome-source.js";
import { readCookiesDatabase } from "../context/cookie-import.js";

const COOKIE_SET_BATCH_SIZE = 200;
/** Chrome ≥ 96 keeps cookies under Network/; older profiles keep them at the root. */
const COOKIE_DB_CANDIDATES = [path.join("Network", "Cookies"), "Cookies"] as const;

export async function importCookies(
  sourceDir: string,
  key: Buffer,
  ses: Session,
  warnings: string[]
): Promise<{ imported: number; skipped: number; domains: number }> {
  const dbPath = COOKIE_DB_CANDIDATES.map((rel) => path.join(sourceDir, rel)).find((p) => existsSync(p));
  if (!dbPath) {
    warnings.push("No cookies were found in this Chrome profile.");
    return { imported: 0, skipped: 0, domains: 0 };
  }
  const { cookies, stats } = await readCookiesDatabase(dbPath, key);
  const nowSeconds = Date.now() / 1000;
  const accepted = new Map<string, typeof cookies[number]>();
  let rejected = 0;
  for (let i = 0; i < cookies.length; i += COOKIE_SET_BATCH_SIZE) {
    await Promise.all(cookies.slice(i, i + COOKIE_SET_BATCH_SIZE).map(async (cookie) => {
      const details = toElectronCookie(cookie, nowSeconds);
      if (!details) return;
      try {
        await ses.cookies.set(details);
        accepted.set(cookieId(cookie), cookie);
      } catch {
        // Do not forward Electron's error text, which can contain data from the source.
        rejected += 1;
      }
    }));
  }
  await ses.cookies.flushStore();
  const domains = new Set<string>();
  let imported = 0;
  for (const stored of await ses.cookies.get({})) {
    const expected = accepted.get(cookieId(stored));
    if (!expected || stored.value !== expected.value || stored.session !== (expected.expires === undefined)) continue;
    domains.add(expected.domain.replace(/^\./, ""));
    accepted.delete(cookieId(stored));
    imported += 1;
  }
  if (stats.skippedCount) warnings.push(`${stats.skippedCount} cookies couldn't be transferred.`);
  if (rejected + accepted.size) warnings.push(`${rejected + accepted.size} cookies couldn't be saved.`);
  if (!imported) warnings.push("No active cookies were imported. Check which Chrome profile you're signed in to.");
  return { imported, skipped: stats.totalRows - imported, domains: domains.size };
}

function cookieId(cookie: { domain?: string; path?: string; name: string }): string {
  return JSON.stringify([cookie.domain, cookie.path, cookie.name]);
}
