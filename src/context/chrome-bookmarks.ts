import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const BOOKMARKS_FILE = "bookmarks.json";
const PAGE_SIZE = 50;
const STORES = ["Bookmarks", "AccountBookmarks"] as const;

type BookmarkNode = { type?: string; name?: string; guid?: string; url?: string; children?: BookmarkNode[] };
type Roots = Record<string, BookmarkNode>;
type Tree = { roots: Roots };
type Snapshot = { tree: Tree; count: number } | { error: "denied" | "encrypted" | "invalid" };

export interface BookmarkPage {
  items: { title: string; folder: string; url?: string }[];
  hasMore: boolean;
}

// Chrome's two stores can use identical root names and numeric IDs. Only a shared
// GUID identifies a mirrored bookmark. The same address in two folders is legitimate.
function* entries(tree: Tree) {
  const seen = new Set<string>();
  function* visit(node: BookmarkNode, folder: string): Generator<{ node: BookmarkNode; folder: string }> {
    if (!node || typeof node !== "object" || (node.children !== undefined && !Array.isArray(node.children))) {
      throw new Error("Invalid bookmark entry.");
    }
    if (node.type === "url") {
      if (node.guid && seen.has(node.guid)) return;
      if (node.guid) seen.add(node.guid);
      yield { node, folder };
      return;
    }
    const next = typeof node.name === "string" && node.name ? (folder ? folder + " / " : "") + node.name : folder;
    for (const child of node.children ?? []) yield* visit(child, next);
  }
  for (const root of Object.values(tree.roots)) yield* visit(root, "");
}

export function countBookmarkUrls(bookmarks: unknown): number {
  const roots = (bookmarks as Tree | null)?.roots;
  if (!roots) return 0;
  let count = 0;
  for (const _entry of entries({ roots })) count++;
  return count;
}

function parseRoots(raw: string): Roots {
  const roots = (JSON.parse(raw) as Tree | null)?.roots;
  if (!roots || typeof roots !== "object" || Array.isArray(roots)) throw new Error("Invalid bookmark file.");
  return roots;
}

async function readStore(dir: string, store: string): Promise<Roots | undefined> {
  try {
    return parseRoots(await readFile(path.join(dir, store), "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  // Current Chrome may also write encrypted mirrors. Never double count those
  // or report an encrypted-only profile as empty.
  for (const name of [`Encrypted${store}2`, `Encrypted${store}`]) {
    try {
      if ((await stat(path.join(dir, name))).size) return undefined;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return {};
}

export async function readChromeBookmarks(dir: string): Promise<Snapshot> {
  const roots: Roots = Object.create(null);
  try {
    for (const store of STORES) {
      const source = await readStore(dir, store);
      if (!source) return { error: "encrypted" };
      for (const [key, root] of Object.entries(source)) {
        let name = store === "AccountBookmarks" && !key.startsWith("account_") ? `account_${key}` : key;
        while (Object.hasOwn(roots, name)) name = `account_${name}`;
        roots[name] = root;
      }
    }
    return { tree: { roots }, count: countBookmarkUrls({ roots }) };
  } catch (err) {
    // JSON parser messages may contain private source text.
    const code = (err as NodeJS.ErrnoException).code;
    return { error: code === "EPERM" || code === "EACCES" ? "denied" : "invalid" };
  }
}

export async function importChromeBookmarks(source: string, target: string) {
  const snapshot = await readChromeBookmarks(source);
  if ("error" in snapshot) return snapshot;
  if (!snapshot.count) return { imported: 0 };
  await mkdir(target, { recursive: true, mode: 0o700 });
  const file = path.join(target, BOOKMARKS_FILE);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(snapshot.tree), { flag: "wx", mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
  return { imported: snapshot.count };
}

function webAddress(value: unknown): string | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.username || url.password || !["https:", "http:"].includes(url.protocol)) return undefined;
  return url.href;
}

export async function readImportedBookmarks(dir: string, query: string, offset: number): Promise<BookmarkPage> {
  const items: BookmarkPage["items"] = [];
  const needle = query.toLowerCase();
  try {
    const roots = parseRoots(await readFile(path.join(dir, BOOKMARKS_FILE), "utf8"));
    for (const { node, folder } of entries({ roots })) {
      const url = webAddress(node.url);
      const title = typeof node.name === "string" ? node.name : "";
      if (needle && ![title, folder, url].some((value) => value?.toLowerCase().includes(needle))) continue;
      if (offset > 0) {
        offset--;
        continue;
      }
      if (items.length === PAGE_SIZE) return { items, hasMore: true };
      items.push({ title, folder, ...(url ? { url } : {}) });
    }
    return { items, hasMore: false };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { items, hasMore: false };
    throw new Error("Couldn't load bookmarks.");
  }
}
