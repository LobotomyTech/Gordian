import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  GORDIAN_BASELINE_FLAGS,
  DEFAULT_RUNTIME_CHANNEL,
  MINIMUM_CHROMIUM_MILESTONE,
  buildElectronLaunchArgs,
  resolveElectronLaunchPlan,
  PermissionPolicyEngine,
  matchOriginPattern,
  type CdpClient
} from "../src/index.js";

describe("electron runtime baseline & permission policy", () => {
  it("targets built-in Electron Chromium and never references external Google Chrome", () => {
    assert.ok(GORDIAN_BASELINE_FLAGS.includes("--disable-blink-features=AutomationControlled"));
    assert.equal(DEFAULT_RUNTIME_CHANNEL, "electron-builtin");
    assert.ok(MINIMUM_CHROMIUM_MILESTONE >= 130);

    const plan = resolveElectronLaunchPlan(
      {
        stateDir: "/tmp/gordian-electron-test",
        remoteDebuggingPort: 9333,
        headless: true
      },
      "darwin"
    );

    assert.equal(plan.channel, "electron-builtin");
    assert.ok(plan.executableCandidates.length > 0);
    for (const candidate of plan.executableCandidates) {
      assert.equal(
        candidate.executablePath.toLowerCase().includes("google chrome"),
        false,
        `Must never reference external Google Chrome: ${candidate.executablePath}`
      );
    }

    assert.ok(plan.args.includes("--state-dir=/tmp/gordian-electron-test"));
    assert.ok(plan.args.includes("--remote-debugging-port=9333"));
    assert.ok(plan.args.includes("--headless"));

    const nonHeadlessArgs = buildElectronLaunchArgs(
      { stateDir: "/tmp/gordian-a", headless: false },
      { executablePath: "/Applications/Gordian.app/Contents/MacOS/Gordian", isPackagedApp: true },
      9444
    );
    assert.equal(nonHeadlessArgs.includes("--headless"), false);
    assert.ok(nonHeadlessArgs.includes("--remote-debugging-port=9444"));
  });

  it("matches exact origins and wildcard subdomains accurately", () => {
    assert.equal(matchOriginPattern("*", "https://any.site.test"), true);
    assert.equal(matchOriginPattern("https://maps.example.com", "https://maps.example.com/path"), true);
    assert.equal(matchOriginPattern("https://*.example.com", "https://app.example.com"), true);
    assert.equal(matchOriginPattern("https://*.example.com", "https://evil-example.com"), false);
  });

  it("resolves exact origin overrides above wildcard rules and compiles CDP calls", async () => {
    const engine = new PermissionPolicyEngine({
      defaults: {
        geolocation: "denied",
        notifications: "denied"
      },
      rules: [
        {
          originPattern: "https://*.example.com",
          permissions: { notifications: "granted", geolocation: "denied" }
        },
        {
          originPattern: "https://maps.example.com",
          permissions: { geolocation: "granted" }
        }
      ]
    });

    const resolved = engine.resolveForOrigin("https://maps.example.com/search?q=coffee");
    assert.equal(resolved.geolocation, "granted");
    assert.equal(resolved.notifications, "granted");

    const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const mockCdp: CdpClient = {
      async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        calls.push({ method, params });
        return {} as T;
      }
    };

    await engine.applyToOrigin(mockCdp, "https://maps.example.com", "ctx_123");

    const grantCall = calls.find((c) => c.method === "Browser.grantPermissions");
    assert.ok(grantCall);
    assert.equal(grantCall.params?.origin, "https://maps.example.com");
    assert.equal(grantCall.params?.browserContextId, "ctx_123");
    assert.ok(
      Array.isArray(grantCall.params?.permissions) &&
        grantCall.params.permissions.includes("geolocation") &&
        grantCall.params.permissions.includes("notifications")
    );

    const deniedMicrophone = calls.find(
      (c) =>
        c.method === "Browser.setPermission" &&
        (c.params?.permission as { name?: string } | undefined)?.name === "microphone"
    );
    assert.ok(deniedMicrophone);
    assert.equal(deniedMicrophone.params?.setting, "denied");
  });
});
