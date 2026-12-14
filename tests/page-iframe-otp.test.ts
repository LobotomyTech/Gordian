import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { WebSocketCdpClient } from "../src/cdp/client.js";
import { seedDefaultProfileCookiesIfNeeded } from "../src/cli-state.js";
import { GordianPage, PermissionPolicyEngine } from "../src/index.js";

describe("iframe coordinate translation, OTP key dispatch, and profile cookie seeding", () => {
  it("translates nested iframe frame-local bounding boxes to top-level viewport coordinates when getContentQuads is unavailable", async () => {
    const dispatchedClicks: Array<{ method: string; params: Record<string, unknown> | undefined; sessionId: string | undefined }> = [];

    const mockCdp = {
      on() {},
      off() {},
      async send<T>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T> {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "main", url: "https://app.example.com/" },
              childFrames: [
                {
                  frame: { id: "outer", parentId: "main", url: "https://auth.example.com/outer" },
                  childFrames: [
                    {
                      frame: { id: "inner", parentId: "outer", url: "https://auth.example.com/inner" }
                    }
                  ]
                }
              ]
            }
          } as T;
        }
        if (method === "Target.getTargets") {
          return { targetInfos: [] } as T;
        }
        if (method === "Accessibility.getFullAXTree") {
          const frameId = String(params?.frameId);
          if (frameId === "main") {
            return {
              nodes: [
                { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2"] },
                { nodeId: "2", role: { value: "Iframe" }, name: { value: "Outer" }, backendDOMNodeId: 10, childIds: [] }
              ]
            } as T;
          }
          if (frameId === "outer") {
            return {
              nodes: [
                { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2"] },
                { nodeId: "2", role: { value: "Iframe" }, name: { value: "Inner" }, backendDOMNodeId: 20, childIds: [] }
              ]
            } as T;
          }
          if (frameId === "inner") {
            return {
              nodes: [
                { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2"] },
                { nodeId: "2", role: { value: "button" }, name: { value: "Sign In" }, backendDOMNodeId: 30, childIds: [] }
              ]
            } as T;
          }
        }
        if (method === "DOM.getFrameOwner") {
          if (params?.frameId === "outer") return { backendNodeId: 10 } as T;
          if (params?.frameId === "inner") return { backendNodeId: 20 } as T;
        }
        if (method === "DOM.getBoxModel") {
          // Force fallback to getBoundingClientRect + border/padding on ancestor owners
          throw new Error("getBoxModel unavailable");
        }
        if (method === "DOM.getContentQuads") {
          return { quads: [] } as T;
        }
        if (method === "DOM.resolveNode") {
          return { object: { objectId: `obj_${params?.backendNodeId}` } } as T;
        }
        if (method === "Runtime.callFunctionOn") {
          const oid = String(params?.objectId);
          const fn = String(params?.functionDeclaration ?? "");
          if (fn.includes("borderLeftWidth")) {
            if (oid === "obj_10") return { result: { value: { x: 100, y: 200 } } } as T;
            if (oid === "obj_20") return { result: { value: { x: 40, y: 50 } } } as T;
          }
          if (fn.includes("getBoundingClientRect") && oid === "obj_30") {
            return { result: { value: { x: 12, y: 18, width: 80, height: 30 } } } as T;
          }
          return { result: {} } as T;
        }
        if (method === "Input.dispatchMouseEvent") {
          dispatchedClicks.push({ method, params, sessionId });
          return {} as T;
        }
        return {} as T;
      }
    } as unknown as WebSocketCdpClient;

    const page = new GordianPage({
      cdp: mockCdp,
      sessionId: "main-session",
      targetId: "main-target",
      browserContextId: "default",
      label: "unit",
      stealth: false
    });

    const snap = await page.snapshot();
    const btnRef = [...snap.refMap.values()].find((n) => n.name === "Sign In")?.ref;
    assert.ok(btnRef);

    const box = await page.boundingBox(btnRef);
    assert.deepEqual(box, { x: 152, y: 268, width: 80, height: 30 });

    await page.click(btnRef);
    const pressEvt = dispatchedClicks.find((e) => e.params?.type === "mousePressed");
    assert.equal(pressEvt?.params?.x, 192);
    assert.equal(pressEvt?.params?.y, 283);
  });

  it("dispatches rawKeyDown + char + keyUp without duplicating text on press() and type()", async () => {
    const keyEvents: Array<Record<string, unknown> | undefined> = [];
    const mockCdp = {
      on() {},
      off() {},
      async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === "Input.dispatchKeyEvent") {
          keyEvents.push(params);
        }
        return {} as T;
      }
    } as unknown as WebSocketCdpClient;

    const page = new GordianPage({
      cdp: mockCdp,
      sessionId: "s1",
      targetId: "t1",
      browserContextId: "default",
      label: "keys",
      stealth: false
    });

    await page.press("7");
    assert.equal(keyEvents.length, 3);
    assert.equal(keyEvents[0]?.type, "rawKeyDown");
    assert.equal(keyEvents[0]?.text, undefined);
    assert.equal(keyEvents[1]?.type, "char");
    assert.equal(keyEvents[1]?.text, "7");
    assert.equal(keyEvents[2]?.type, "keyUp");

    keyEvents.length = 0;
    await page.keyboard.type("42");
    assert.equal(keyEvents.length, 6);
    assert.deepEqual(
      keyEvents.map((e) => `${e?.type}:${e?.text ?? e?.key}`),
      ["rawKeyDown:4", "char:4", "keyUp:4", "rawKeyDown:2", "char:2", "keyUp:2"]
    );
  });

  it("omits browserContextId when compiling permissions for default context and seeds profile cookies only once per digest", async () => {
    const engine = new PermissionPolicyEngine();
    const cmds = engine.compileCdpCommands("https://appstoreconnect.apple.com", "default");
    for (const cmd of cmds) {
      assert.equal("browserContextId" in cmd.params, false);
    }

    const tmp = await mkdtemp(path.join(os.tmpdir(), "gordian-seed-once-"));
    try {
      const cookieFile = path.join(tmp, "gordian-cookies.json");
      await writeFile(
        cookieFile,
        JSON.stringify([{ name: "myacinfo", value: "initial", domain: ".apple.com", path: "/" }]),
        "utf8"
      );

      let setCookieCalls = 0;
      const mockCdp = {
        async send<T>(method: string): Promise<T> {
          if (method === "Storage.setCookies") setCookieCalls += 1;
          return {} as T;
        }
      } as unknown as WebSocketCdpClient;

      assert.equal(await seedDefaultProfileCookiesIfNeeded(tmp, mockCdp), 1);
      assert.equal(setCookieCalls, 1);

      // Second call with unchanged digest must NOT overwrite live profile cookies.
      assert.equal(await seedDefaultProfileCookiesIfNeeded(tmp, mockCdp), 0);
      assert.equal(setCookieCalls, 1);

      // Updating cookie template re-seeds once.
      await writeFile(
        cookieFile,
        JSON.stringify([{ name: "myacinfo", value: "updated", domain: ".apple.com", path: "/" }]),
        "utf8"
      );
      assert.equal(await seedDefaultProfileCookiesIfNeeded(tmp, mockCdp), 1);
      assert.equal(setCookieCalls, 2);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
