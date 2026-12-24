import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { importChromeHistory, readChromeHistory } from "../src/context/chrome-history.js";
import { readCookiesDatabase } from "../src/context/cookie-import.js";

it("imports WAL visits in order with precise timestamps, pagination and literal search", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "gordian-history-"));
  const source = new DatabaseSync(path.join(root, "History"));
  try {
    source.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE urls(id INTEGER PRIMARY KEY, url TEXT, title TEXT, last_visit_time INTEGER);
      INSERT INTO urls VALUES (1, 'https://example.test/', '100%', 13344473600000000);
      CREATE TABLE visits(url INTEGER, visit_time INTEGER);
      WITH RECURSIVE counts(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM counts WHERE n<50)
        INSERT INTO visits SELECT 1, 13344473600000000 - n*1000000 FROM counts;
    `);
    const target = path.join(root, "target");
    assert.equal(await importChromeHistory(root, target), 51);
    assert.equal((await stat(path.join(target, "chrome-history.sqlite"))).mode & 0o777, 0o600);
    const page = readChromeHistory(target, "100%", 0);
    assert.equal(page.visits.length, 50);
    assert.equal(page.hasMore, true);
    assert.equal(page.visits[0]?.visitedAt, 1_700_000_000_000);
    const last = readChromeHistory(target, "EXAMPLE", 50);
    assert.equal(last.hasMore, false);
    assert.equal(last.visits[0]?.visitedAt, 1_699_999_950_000);
    assert.equal(readChromeHistory(target, "_", 0).visits.length, 0);
    assert.equal(await importChromeHistory(root, target), 0);
    assert.equal(source.prepare("SELECT count(*) n FROM visits").get()?.n, 51);
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("does not replace a first-party cookie with a partitioned one", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "gordian-partition-"));
  const file = path.join(root, "Cookies");
  try {
    const db = new DatabaseSync(file);
    try {
      db.exec(`
        CREATE TABLE cookies(host_key, name, value, path, expires_utc, is_secure, is_httponly, samesite,
                             encrypted_value, top_frame_site_key);
        INSERT INTO cookies VALUES ('.example.test', 'test', '', '/', 0, 1, 1, 1, NULL, ''),
                                   ('.example.test', 'test', '', '/', 0, 1, 1, 1, NULL, 'https://other.test');
      `);
    } finally {
      db.close();
    }
    const result = await readCookiesDatabase(file, Buffer.alloc(16));
    assert.deepEqual(result.stats, { totalRows: 2, decryptedCount: 1, skippedCount: 1 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
