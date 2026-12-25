import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { importChromeBookmarks, readImportedBookmarks } from "../src/context/chrome-bookmarks.js";
import { countBookmarkUrls, listChromeSourceProfiles } from "../src/context/chrome-source.js";

const link = (guid: string, url = "https://example.org/") => ({ type: "url", guid, name: "Sample " + guid, url });
const folder = (...children: unknown[]) => ({ type: "folder", name: "Research", children });

describe("Chrome account and local bookmarks", () => {
  let root: string;
  let source: string;
  let target: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "gordian-bookmarks-"));
    source = path.join(root, "Default");
    target = path.join(root, "target");
    await mkdir(source);
  });
  afterEach(async () => rm(root, { recursive: true, force: true }));

  const save = (name: string, roots: object) => writeFile(path.join(source, name), JSON.stringify({ roots }));
  const preview = async () => (await listChromeSourceProfiles([{ root, browser: "chrome", keychain: [] }]))[0]!;
  const importAll = () => importChromeBookmarks(source, target);
  const view = (query = "", offset = 0) => readImportedBookmarks(target, query, offset);

  it("handles missing or empty local stores and does not count encrypted mirrors", async () => {
    assert.equal((await preview()).bookmarks, 0);
    await save("AccountBookmarks", { bookmark_bar: folder(folder(link("a"))) });
    assert.equal((await preview()).bookmarks, 1);
    await save("Bookmarks", { bookmark_bar: folder() });
    await writeFile(path.join(source, "EncryptedAccountBookmarks2"), "mirror");
    const profile = await preview();
    assert.equal(profile.bookmarks, 1);
    assert.ok(!JSON.stringify(profile).includes("Sample"));
    assert.deepEqual(await importAll(), { imported: 1 });
    assert.equal((await view("research")).items.length, 1);
    assert.equal((await stat(path.join(target, "bookmarks.json"))).mode & 0o777, 0o600);
  });

  it("keeps overlapping root names and distinct bookmarks at the same URL, including on reimport", async () => {
    await save("Bookmarks", { bookmark_bar: folder(link("a")), account_bookmark_bar: folder(link("b")) });
    await save("AccountBookmarks", { bookmark_bar: folder(link("b"), link("c")), account_other: folder(link("d")) });
    assert.equal((await preview()).bookmarks, 4);
    assert.deepEqual(await importAll(), { imported: 4 });
    assert.deepEqual(await importAll(), { imported: 4 });
    const stored = await readFile(path.join(target, "bookmarks.json"), "utf8");
    assert.equal(countBookmarkUrls(JSON.parse(stored)), 4);
    assert.equal((await view("EXAMPLE")).items.length, 4);
    assert.equal((await view("sample C")).items.length, 1);
  });

  it("keeps previous data and redacts malformed input or permission failures", async () => {
    await save("Bookmarks", { other: folder(link("a")) });
    await importAll();
    const file = path.join(source, "AccountBookmarks");
    await writeFile(file, 'private-sentinel{"roots":');
    assert.deepEqual(await importAll(), { error: "invalid" });
    assert.equal((await preview()).bookmarks, undefined);
    await chmod(file, 0o000);
    try {
      assert.equal((await preview()).bookmarkError, "denied");
      assert.deepEqual(await importAll(), { error: "denied" });
    } finally {
      await chmod(file, 0o600);
    }
    await rm(file);
    await writeFile(path.join(source, "EncryptedAccountBookmarks2"), "opaque");
    assert.equal((await preview()).bookmarkError, "encrypted");
    assert.deepEqual(await importAll(), { error: "encrypted" });
    assert.equal((await view()).items.length, 1);
  });

  it("reads legacy snapshots, paginates, and never hands active or privileged links to settings", async () => {
    await mkdir(target);
    const links = Array.from({ length: 50 }, (_, i) => link(String(i)));
    const other = folder(...links, link("x", "javascript:void(0)"), link("y", "file:///"), link("z", "gordian://settings"));
    await writeFile(path.join(target, "bookmarks.json"), JSON.stringify({ version: 1, roots: { other } }));
    const first = await view();
    assert.equal(first.items.length, 50);
    assert.equal(first.hasMore, true);
    const last = await view("", first.items.length);
    assert.equal(last.hasMore, false);
    assert.equal(last.items.length, 3);
    assert.ok(last.items.every((item) => item.url === undefined));
  });
});
