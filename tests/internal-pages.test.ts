import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  blocksInternalNavigation,
  getInternalHost,
  isTrustedInternalSender,
  toDisplayUrl,
  type IpcSenderLike
} from "../src/electron/internal-url.js";

function senderAt(url: string, parent: unknown = null): IpcSenderLike {
  return { senderFrame: { url, parent } };
}

describe("gordian:// internal page security", () => {
  it("accepts IPC only from the top frame of an allowed internal page", () => {
    assert.equal(isTrustedInternalSender(senderAt("gordian://settings/import"), ["settings"]), true);
    assert.equal(isTrustedInternalSender(senderAt("gordian://newtab/"), ["settings", "newtab"]), true);
  });

  it("rejects IPC from web origins, other internal hosts, subframes and missing frames", () => {
    const settingsOnly = ["settings"] as const;
    assert.equal(isTrustedInternalSender(senderAt("https://evil.example/gordian://settings"), settingsOnly), false);
    assert.equal(isTrustedInternalSender(senderAt("http://127.0.0.1:8080/"), settingsOnly), false);
    assert.equal(isTrustedInternalSender(senderAt("file:///tmp/settings.html"), settingsOnly), false);
    assert.equal(isTrustedInternalSender(senderAt("gordian://newtab/"), settingsOnly), false);
    assert.equal(isTrustedInternalSender(senderAt("gordian://unknown/"), settingsOnly), false);
    assert.equal(isTrustedInternalSender(senderAt("gordian://settings/", { url: "https://x" }), settingsOnly), false);
    assert.equal(isTrustedInternalSender({ senderFrame: null }, settingsOnly), false);
    assert.equal(isTrustedInternalSender(senderAt("not a url"), settingsOnly), false);
  });

  it("blocks web pages from navigating into internal pages but not the reverse", () => {
    assert.equal(blocksInternalNavigation("https://example.com/", "gordian://settings"), true);
    assert.equal(blocksInternalNavigation("", "gordian://settings/import"), true);
    assert.equal(blocksInternalNavigation("gordian://settings/", "gordian://settings/import"), false);
    assert.equal(blocksInternalNavigation("gordian://newtab/", "https://github.com"), false);
  });

  it("maps canonical internal URLs to the short omnibox form", () => {
    assert.equal(toDisplayUrl("gordian://newtab/"), "gordian://newtab");
    assert.equal(toDisplayUrl("gordian://settings/import"), "gordian://settings/import");
    assert.equal(toDisplayUrl("https://example.com/"), "https://example.com/");
    assert.equal(getInternalHost("gordian://settings/approvals"), "settings");
    assert.equal(getInternalHost("gordian://elsewhere/"), undefined);
  });
});
