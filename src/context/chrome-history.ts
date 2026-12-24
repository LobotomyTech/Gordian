import { existsSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { withSqliteSnapshot } from "./cookie-import.js";

const HISTORY_FILE = "chrome-history.sqlite";
const WEBKIT_EPOCH_MICROS = 11_644_473_600_000_000n;
const PAGE_SIZE = 50;

export interface HistoryVisit {
  url: string;
  title: string;
  visitedAt: number;
}

export interface HistoryPage {
  visits: HistoryVisit[];
  hasMore: boolean;
}

/** Keep individual visits, including repeated visits to a URL. Some exports only have URLs. */
function copyVisits(source: DatabaseSync, destination: DatabaseSync): number {
  const hasVisits = source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='visits'").get();
  const rows = source.prepare(hasVisits
    ? `SELECT u.url, u.title, coalesce(v.visit_time, u.last_visit_time) AS stamp
       FROM urls u LEFT JOIN visits v ON v.url = u.id`
    : "SELECT url, title, last_visit_time AS stamp FROM urls");
  rows.setReadBigInts(true);
  const insert = destination.prepare(
    "INSERT INTO visits(url, title, stamp) VALUES (?, ?, ?) ON CONFLICT(stamp, url) DO NOTHING"
  );
  let imported = 0;
  for (const { url, title, stamp } of rows.iterate()) {
    if (typeof url !== "string" || typeof stamp !== "bigint" || stamp <= 0n) continue;
    // Only store addresses that can be opened safely from the privileged settings page.
    if (!URL.canParse(url)) continue;
    const parsed = new URL(url);
    if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password) continue;
    imported += Number(insert.run(parsed.href, typeof title === "string" ? title : "", stamp).changes);
  }
  return imported;
}

export async function importChromeHistory(sourceDir: string, targetDir: string): Promise<number> {
  const sourceFile = path.join(sourceDir, "History");
  if (!existsSync(sourceFile)) return 0;
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  const file = path.join(targetDir, HISTORY_FILE);
  await (await open(file, "a", 0o600)).close();
  return withSqliteSnapshot(sourceFile, (source) => {
    const destination = new DatabaseSync(file);
    try {
      destination.exec(`BEGIN;
        CREATE TABLE IF NOT EXISTS visits (
          url TEXT NOT NULL, title TEXT NOT NULL, stamp INTEGER NOT NULL,
          PRIMARY KEY (stamp, url)
        ) WITHOUT ROWID`);
      const imported = copyVisits(source, destination);
      destination.exec("COMMIT");
      return imported;
    } finally {
      // Closing with an open transaction rolls it back, keeping earlier imports intact.
      destination.close();
    }
  });
}

export function readChromeHistory(targetDir: string, query: string, offset: number): HistoryPage {
  const file = path.join(targetDir, HISTORY_FILE);
  if (!existsSync(file)) return { visits: [], hasMore: false };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const statement = db.prepare(`SELECT url, title, stamp FROM visits
      WHERE $query = '' OR instr(lower(title), lower($query)) OR instr(lower(url), lower($query))
      ORDER BY stamp DESC, url DESC LIMIT $limit OFFSET $offset`);
    statement.setReadBigInts(true);
    const rows = statement.all({ $query: query, $limit: PAGE_SIZE + 1, $offset: offset });
    return {
      visits: rows.slice(0, PAGE_SIZE).map(({ url, title, stamp }) => ({
        url: String(url), title: String(title), visitedAt: Number((BigInt(String(stamp)) - WEBKIT_EPOCH_MICROS) / 1000n)
      })),
      hasMore: rows.length > PAGE_SIZE
    };
  } finally {
    db.close();
  }
}
