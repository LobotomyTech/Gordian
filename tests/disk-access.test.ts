import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChromeBrowserRoot } from "../src/context/chrome-source.js";
import {
  appBundlePath,
  checkChromeDataAccess,
  isAccessGuideDismissed,
  markAccessGuideDismissed,
  shouldOfferAccessGuideAtLaunch,
  type LaunchOfferInput
} from "../src/electron/disk-access.js";

const NO_ACCESS = 0o000;
const OWNER_ACCESS = 0o700;

function root(dir: string): ChromeBrowserRoot {
  return { browser: "chrome", root: dir, keychain: [] };
}

describe("Full Disk Access detection and launch-time guide", () => {
  let base = "";

  before(async () => {
    base = await mkdtemp(path.join(os.tmpdir(), "gordian-disk-access-"));
  });

  after(async () => {
    await chmod(path.join(base, "locked"), OWNER_ACCESS).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    });
    await rm(base, { recursive: true, force: true });
  });

  it("reports absent, granted and denied Chrome data folders", async () => {
    assert.equal(await checkChromeDataAccess([root(path.join(base, "missing"))]), "absent");

    const readable = path.join(base, "readable");
    await mkdir(path.join(readable, "Default"), { recursive: true });
    assert.equal(await checkChromeDataAccess([root(readable)]), "granted");

    // A folder macOS privacy protection blocks behaves like one we may not list.
    const locked = path.join(base, "locked");
    await mkdir(locked);
    await chmod(locked, NO_ACCESS);
    assert.equal(await checkChromeDataAccess([root(locked)]), "denied");
    // A readable folder from another browser does not mean Chrome is readable.
    assert.equal(await checkChromeDataAccess([root(locked), root(readable)]), "denied");
    assert.equal(await checkChromeDataAccess([root(readable), root(locked)]), "denied");
    assert.equal(await checkChromeDataAccess([root(path.join(base, "missing")), root(locked)]), "denied");
  });

  it("offers the guide only to a person who opened the app and cannot import", () => {
    const person: LaunchOfferInput = { agentLaunch: false, headless: false, access: "denied", dismissed: false };
    assert.equal(shouldOfferAccessGuideAtLaunch(person), true);
    assert.equal(shouldOfferAccessGuideAtLaunch({ ...person, agentLaunch: true }), false);
    assert.equal(shouldOfferAccessGuideAtLaunch({ ...person, headless: true }), false);
    assert.equal(shouldOfferAccessGuideAtLaunch({ ...person, dismissed: true }), false);
    assert.equal(shouldOfferAccessGuideAtLaunch({ ...person, access: "granted" }), false);
    assert.equal(shouldOfferAccessGuideAtLaunch({ ...person, access: "absent" }), false);
  });

  it("remembers Not Now and survives a malformed preference file", async () => {
    const stateDir = path.join(base, "state");
    assert.equal(await isAccessGuideDismissed(stateDir), false);
    await markAccessGuideDismissed(stateDir, new Date("2026-12-24T00:00:00Z"));
    assert.equal(await isAccessGuideDismissed(stateDir), true);

    const broken = path.join(base, "broken");
    await mkdir(broken);
    await writeFile(path.join(broken, "access-guide.json"), "{not json", "utf8");
    assert.equal(await isAccessGuideDismissed(broken), false);
  });

  it("finds the app bundle to drag from the executable path", () => {
    assert.equal(appBundlePath("/Applications/Gordian.app/Contents/MacOS/Gordian"), "/Applications/Gordian.app");
    assert.equal(
      appBundlePath("/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
      "/repo/node_modules/electron/dist/Electron.app"
    );
    assert.equal(appBundlePath("/usr/local/bin/node"), undefined);
  });
});
