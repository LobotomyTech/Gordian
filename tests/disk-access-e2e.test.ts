import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GordianRuntime, type BrowserStateSnapshot } from "../src/index.js";

const ACCESS_STATES = ["granted", "denied", "absent"];
const HTTP_CONFLICT = 409;

describe("Full Disk Access guide never blocks headless agents", () => {
  let stateDir = "";
  let controlUrl = "";
  let runtime: GordianRuntime;

  before(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "gordian-access-e2e-"));
    runtime = new GordianRuntime({ daemon: { stateDir, headless: true } });
    await runtime.start();
    controlUrl = (await runtime.daemon.controlRequest<BrowserStateSnapshot>("GET", "/v1/state")).controlUrl;
  });

  after(async () => {
    await runtime?.close().catch((err: unknown) => console.warn("runtime close failed", err));
    await rm(stateDir, { recursive: true, force: true });
  });

  it("reports Chrome data access without prompting", async () => {
    const res = await fetch(new URL("/v1/permissions", controlUrl));
    assert.equal(res.status, 200);
    const body = (await res.json()) as { chromeData: string; guideOpen: boolean };
    assert.ok(ACCESS_STATES.includes(body.chromeData), JSON.stringify(body));
    assert.equal(body.guideOpen, false);
  });

  it("refuses to show the guide panel when there is no window", async () => {
    const res = await fetch(new URL("/v1/permissions/guide", controlUrl), { method: "POST" });
    assert.equal(res.status, HTTP_CONFLICT);
    const body = (await res.json()) as { opened: boolean; error?: string };
    assert.equal(body.opened, false);
    assert.match(body.error ?? "", /without a window/);
    const after = (await (await fetch(new URL("/v1/permissions", controlUrl))).json()) as { guideOpen: boolean };
    assert.equal(after.guideOpen, false);
  });
});
