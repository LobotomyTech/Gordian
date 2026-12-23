import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  GordianRuntime,
  WebSocketCdpClient,
  type BrowserStateSnapshot,
  type TabInfo
} from "../src/index.js";
import type { PendingApproval } from "../src/electron/contracts.js";

/** Developer details that must never reach the browser frame. */
const LEAK_PATTERN = /CDP|127\.0\.0\.1|9333|ts_\d|persist:|TaskSpace/;
const WAIT_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 80;
/** How long the bubble gets to (wrongly) appear for an agent-owned tab. */
const NO_BUBBLE_GRACE_MS = 800;
/** Sign-in fixture credentials; distinctive so any leak into logs or history is easy to spot. */
const TEST_USERNAME = "gordian-tester-41";
const TEST_PASSWORD = "Pw-never-logged-9317";
const BASIC_AUTH_HEADER = `Basic ${Buffer.from(`${TEST_USERNAME}:${TEST_PASSWORD}`).toString("base64")}`;
const KEY_CODES: Record<string, number> = { Enter: 13, Escape: 27 };

type StateWithApprovals = BrowserStateSnapshot & { pendingApprovals?: PendingApproval[] };
interface CdpTarget {
  id: string;
  type: string;
  url: string;
  webSocketDebuggerUrl: string;
}

async function waitFor<T>(label: string, probe: () => Promise<T | undefined | null | false>): Promise<T> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) {
        return value;
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ""}`);
}

describe("Chrome-style browser frame", () => {
  let runtime: GordianRuntime;
  let server: http.Server;
  let stateDir = "";
  let baseUrl = "";
  let devtoolsBase = "";
  const clients: WebSocketCdpClient[] = [];

  const control = <T>(method: "GET" | "POST" | "DELETE", endpoint: string, body?: unknown) =>
    runtime.daemon.controlRequest<T>(method, endpoint, body);
  const state = () => control<StateWithApprovals>("GET", "/v1/state");

  async function connect(match: (t: CdpTarget) => boolean): Promise<WebSocketCdpClient> {
    const target = await waitFor("CDP target", async () => {
      const list = (await (await fetch(`${devtoolsBase}/json/list`)).json()) as CdpTarget[];
      return list.find((t) => t.type === "page" && match(t));
    });
    const client = new WebSocketCdpClient(target.webSocketDebuggerUrl);
    await client.connect();
    clients.push(client);
    return client;
  }

  async function evaluate<T>(client: WebSocketCdpClient, expression: string, userGesture = false): Promise<T> {
    const res = await client.send<{ result: { value?: T }; exceptionDetails?: { text: string } }>(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true, userGesture }
    );
    if (res.exceptionDetails) {
      throw new Error(`evaluate failed: ${res.exceptionDetails.text}`);
    }
    return res.result.value as T;
  }

  /** The test site itself lives on loopback; showing the visited site's address is expected, any other endpoint is not. */
  const withoutTestSite = (text: string) => text.replaceAll(new URL(baseUrl).host, "test-site");
  const shell = () => connect((t) => t.url.endsWith("/renderer/index.html"));
  const overlay = () => connect((t) => t.url.endsWith("/renderer/overlay.html"));

  /** Opens an ordinary tab for the person, focused, and returns a CDP session on its loaded page. */
  async function openHumanPage(pathAndQuery: string): Promise<{ tab: TabInfo; page: WebSocketCdpClient }> {
    const { tab } = await control<{ tab: TabInfo }>("POST", "/v1/tabs", { url: `${baseUrl}${pathAndQuery}`, activate: true });
    const page = await connect((t) => t.id === tab.targetId);
    await waitFor("page to finish loading", () => evaluate<boolean>(page, `document.readyState === "complete"`));
    return { tab, page };
  }

  /** Text of the page dialog (message or sign-in) once it is on screen. */
  const pageDialogText = (client: WebSocketCdpClient, contains: string) =>
    waitFor(`page dialog showing "${contains}"`, () =>
      evaluate<string | false>(client, `(() => {
        const panel = document.querySelector(".panel.dialog");
        return panel && !panel.hidden && panel.innerText.includes(${JSON.stringify(contains)}) ? panel.innerText : false;
      })()`)
    );

  async function press(client: WebSocketCdpClient, key: string): Promise<void> {
    const code = KEY_CODES[key];
    const text = key === "Enter" ? "\r" : undefined;
    await client.send("Input.dispatchKeyEvent", {
      type: "keyDown", key, code: key, windowsVirtualKeyCode: code, ...(text ? { text } : {})
    });
    await client.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: code });
  }

  before(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "gordian-ui-shell-e2e-"));
    server = http.createServer((req, res) => {
      if (req.url === "/basic") {
        if (req.headers.authorization !== BASIC_AUTH_HEADER) {
          res.writeHead(401, { "www-authenticate": 'Basic realm="Shell test"', "content-type": "text/plain" });
          res.end("sign in required");
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><title>Members</title><p id=\"status\">authorised</p>");
        return;
      }
      const title = req.url?.startsWith("/agent") ? "Agent Fare Page" : "Shell Test Page";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1></body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    baseUrl = `http://127.0.0.1:${addr.port}`;

    runtime = new GordianRuntime({ daemon: { stateDir, headless: true } });
    await runtime.start();
    const record = runtime.daemon.currentState;
    assert.ok(record);
    devtoolsBase = `http://${new URL(record.webSocketDebuggerUrl).host}`;
  });

  after(async () => {
    for (const client of clients) {
      await client.close().catch((err) => console.error("closing CDP client failed:", err));
    }
    await runtime?.close().catch((err) => console.error("closing runtime failed:", err));
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true });
  });

  it("shows the person's tabs and agent tasks as a named tab group, with no developer details", async () => {
    await control("POST", "/v1/tabs", { url: baseUrl, activate: true });
    await control("POST", "/v1/taskspaces", { name: "Flight search", initialUrl: `${baseUrl}/agent`, activate: false });
    const client = await shell();

    const strip = await waitFor("tab strip with a group", async () => {
      const snapshot = await evaluate<{ tabs: string[]; chip: string; chipTitle: string; text: string }>(client, `(() => {
        const chip = document.querySelector(".group-chip");
        return {
          tabs: [...document.querySelectorAll(".tab .tab-title")].map((el) => el.textContent),
          chip: chip ? chip.textContent : "",
          chipTitle: chip ? chip.title : "",
          text: document.body.innerText
        };
      })()`);
      return snapshot.tabs.includes("Agent Fare Page") && snapshot.tabs.includes("Shell Test Page") && snapshot;
    });
    assert.equal(strip.chip, "Flight search");
    assert.equal(strip.chipTitle, "Agent is using these tabs");
    assert.doesNotMatch(withoutTestSite(strip.text), LEAK_PATTERN);

    await control("POST", "/v1/taskspaces/Flight%20search/ownership", { ownership: "human" });
    await waitFor("chip to reflect the person taking over", () =>
      evaluate<boolean>(client, `document.querySelector(".group-chip").title === "You're using these tabs"`)
    );
    await control("POST", "/v1/taskspaces/Flight%20search/ownership", { ownership: "agent" });
  });

  it("opens the profile menu above the page and switches profile from it", async () => {
    await control("POST", "/v1/profiles", { name: "Work", switch: false });
    const shellClient = await shell();
    const overlayClient = await overlay();
    await evaluate(shellClient, `document.getElementById("btn-avatar").click()`);

    const menuText = await waitFor("profile menu", () =>
      evaluate<string | false>(overlayClient, `(() => {
        const panel = document.getElementById("panel");
        return !panel.hidden && document.querySelector('[data-profile-id="work"]') ? panel.innerText : false;
      })()`)
    );
    assert.match(menuText, /Import from Chrome…/);
    assert.match(menuText, /New Isolated Profile/);
    assert.match(menuText, /Run in Background/);
    assert.doesNotMatch(withoutTestSite(menuText), LEAK_PATTERN);

    await evaluate(overlayClient, `document.querySelector('[data-profile-id="work"]').click()`);
    await waitFor("profile switch", async () => (await state()).activeProfileId === "work");
    await waitFor("menu to close", () => evaluate<boolean>(overlayClient, `document.getElementById("panel").hidden`));
    await control("POST", "/v1/profiles/switch", { profileId: "default" });
  });

  it("asks the person through a bubble for their own tab, and not for an agent-owned tab", async () => {
    const overlayClient = await overlay();
    const requestNotifications = async (tab: TabInfo) => {
      const page = await connect((t) => t.id === tab.targetId);
      await waitFor("page to finish loading", () =>
        evaluate<boolean>(page, `location.origin === ${JSON.stringify(baseUrl)} && document.readyState === "complete"`)
      );
      // Not awaited: the request only settles once someone answers it.
      await evaluate(page, `void Notification.requestPermission().then((r) => { window.__permission = r; })`, true);
      return page;
    };

    // Agents are denied site permissions by default; ask instead so a pending request exists.
    await control("POST", "/v1/policy", { agent: { permission: "ask" } });
    const { tab: agentTab } = await control<{ tab: TabInfo }>("POST", "/v1/taskspaces", {
      name: "Inbox cleanup",
      initialUrl: `${baseUrl}/agent?task=inbox`
    });
    await control("POST", `/v1/tabs/${agentTab.tabId}/activate`);
    // With the agent policy set to ask, the request waits for the agent and no bubble appears.
    await requestNotifications(agentTab);
    await waitFor("agent approval to be pending", async () =>
      (await state()).pendingApprovals?.some((a) => a.tabId === agentTab.tabId)
    );
    await new Promise((r) => setTimeout(r, NO_BUBBLE_GRACE_MS));
    assert.equal(await evaluate<number>(overlayClient, `document.querySelectorAll(".bubble").length`), 0);

    // Headless windows count as unattended, so the person's tab lives in a task they own.
    const { tab } = await control<{ tab: TabInfo }>("POST", "/v1/taskspaces", {
      name: "My tab",
      initialUrl: `${baseUrl}/?ask`
    });
    await control("POST", "/v1/taskspaces/My%20tab/ownership", { ownership: "human" });
    await control("POST", `/v1/tabs/${tab.tabId}/activate`);
    const page = await requestNotifications(tab);
    const bubbleText = await waitFor("approval bubble", () =>
      evaluate<string | false>(overlayClient, `(() => {
        const bubble = document.querySelector(".panel.bubble");
        return bubble && !bubble.hidden ? bubble.innerText : false;
      })()`)
    );
    assert.match(bubbleText, /Show notifications/);
    assert.match(bubbleText, /Deny/);
    assert.match(bubbleText, /Allow/);

    await evaluate(overlayClient, `document.querySelector('[data-decision="allow"]').click()`);
    await waitFor("permission to be granted", () => evaluate<boolean>(page, `window.__permission === "granted"`));
    const after = await state();
    assert.equal(after.pendingApprovals?.some((a) => a.tabId === tab.tabId), false);
    await control("DELETE", "/v1/taskspaces/Inbox%20cleanup");
    await control("DELETE", "/v1/taskspaces/My%20tab");
    await control("POST", "/v1/policy", { agent: { permission: "deny" } });
  });

  it("shows a page message for the person's tab and lets the page continue after OK", async () => {
    const overlayClient = await overlay();
    const { tab, page } = await openHumanPage("/?dialog=alert");
    // Deferred: alert() blocks the page until it is answered.
    await evaluate(page, `void setTimeout(() => { alert("hi"); window.__after = "continued"; }, 0)`);

    const text = await pageDialogText(overlayClient, "hi");
    assert.match(text, /says/);
    assert.doesNotMatch(withoutTestSite(text), LEAK_PATTERN);
    assert.equal(await evaluate<number>(overlayClient, `document.querySelectorAll('.panel.dialog [data-decision="deny"]').length`), 0);

    // Another tab hides the message; coming back shows it again, still unanswered.
    const other = (await state()).visibleTabs.find((t) => t.tabId !== tab.tabId && t.spaceId === null);
    assert.ok(other);
    await control("POST", `/v1/tabs/${other.tabId}/activate`);
    await waitFor("dialog to hide on another tab", () => evaluate<boolean>(overlayClient, `document.getElementById("panel").hidden`));
    await control("POST", `/v1/tabs/${tab.tabId}/activate`);
    await pageDialogText(overlayClient, "hi");
    await evaluate(overlayClient, `document.querySelector('.panel.dialog [data-decision="allow"]').click()`);
    await waitFor("page to continue", () => evaluate<boolean>(page, `window.__after === "continued"`));
    await waitFor("dialog to close", () => evaluate<boolean>(overlayClient, `document.getElementById("panel").hidden`));
  });

  it("answers confirm with Esc (Cancel) and prompt with Enter (OK)", async () => {
    const overlayClient = await overlay();
    const { page } = await openHumanPage("/?dialog=confirm");
    await evaluate(page, `void setTimeout(() => { window.__confirm = confirm("Delete the draft?"); }, 0)`);
    await pageDialogText(overlayClient, "Delete the draft?");
    await press(overlayClient, "Escape");
    await waitFor("confirm to return false", () => evaluate<boolean>(page, `window.__confirm === false`));

    // Electron blocks prompt() in the top frame; a same-origin frame's prompt reaches the browser.
    await evaluate(page, `(() => {
      const frame = document.createElement("iframe");
      frame.src = "/?frame";
      frame.onload = () => setTimeout(() => { window.__prompt = frame.contentWindow.prompt("Your name?", "Ada"); }, 0);
      document.body.append(frame);
    })()`);
    await pageDialogText(overlayClient, "Your name?");
    assert.equal(await evaluate<string>(overlayClient, `document.querySelector(".dialog-input").value`), "Ada");
    await evaluate(overlayClient, `(() => { const input = document.querySelector(".dialog-input"); input.value = "Grace"; input.focus(); })()`);
    await press(overlayClient, "Enter");
    await waitFor("prompt to return the typed answer", () => evaluate<boolean>(page, `window.__prompt === "Grace"`));
  });

  it("signs in through the sheet without keeping the credentials anywhere", async () => {
    const overlayClient = await overlay();
    const { page } = await openHumanPage("/?signin");
    await evaluate(page, `void setTimeout(() => { location.href = "/basic"; }, 0)`);

    const text = await pageDialogText(overlayClient, "Sign in");
    assert.match(text, /Username/);
    assert.match(text, /Password/);
    await evaluate(overlayClient, `(() => {
      const [user, pass] = document.querySelectorAll(".panel.dialog input");
      user.value = ${JSON.stringify(TEST_USERNAME)};
      user.dispatchEvent(new Event("input"));
      pass.value = ${JSON.stringify(TEST_PASSWORD)};
      document.querySelector('.panel.dialog [data-decision="allow"]').click();
    })()`);
    await waitFor("site to accept the sign-in", () =>
      evaluate<boolean>(page, `document.getElementById("status")?.textContent === "authorised"`)
    );

    const history = JSON.stringify(await control("GET", "/v1/approvals/history?limit=200"));
    assert.match(history, /basic-auth/);
    const log = await readFile(path.join(stateDir, "electron.log"), "utf8");
    for (const secret of [TEST_USERNAME, TEST_PASSWORD]) {
      assert.equal(history.includes(secret), false, "credentials must not reach approval history");
      assert.equal(log.includes(secret), false, "credentials must not reach the app log");
    }
    assert.equal(await evaluate<number>(overlayClient, `document.querySelectorAll(".panel input").length`), 0);
  });

  it("leaves page messages in agent-owned tabs to the agent", async () => {
    const overlayClient = await overlay();
    const { tab } = await control<{ tab: TabInfo }>("POST", "/v1/taskspaces", {
      name: "Reply drafts",
      initialUrl: `${baseUrl}/agent?task=drafts`
    });
    await control("POST", `/v1/tabs/${tab.tabId}/activate`);
    const page = await connect((t) => t.id === tab.targetId);
    await waitFor("agent page to load", () => evaluate<boolean>(page, `document.readyState === "complete"`));
    await evaluate(page, `void setTimeout(() => alert("agent only"), 0)`);

    const pending = await waitFor("agent page message to wait for the agent", async () =>
      (await state()).pendingApprovals?.find((a) => a.tabId === tab.tabId && a.kind === "dialog")
    );
    await new Promise((r) => setTimeout(r, NO_BUBBLE_GRACE_MS));
    assert.equal(await evaluate<boolean>(overlayClient, `document.getElementById("panel").hidden`), true);
    await control("POST", `/v1/approvals/${pending.id}/resolve`, { decision: "allow" });
    await control("DELETE", "/v1/taskspaces/Reply%20drafts");
  });

  it("forgets tabs closed directly through CDP so later closes keep working", async () => {
    const { tab: humanTab } = await control<{ tab: TabInfo }>("POST", "/v1/tabs", { url: baseUrl, activate: false });
    const { tab: taskTab } = await control<{ tab: TabInfo }>("POST", "/v1/taskspaces", {
      name: "cdp-closed",
      initialUrl: baseUrl
    });
    const browser = await runtime.daemon.getClient();
    for (const tab of [humanTab, taskTab]) {
      await browser.send("Target.closeTarget", { targetId: tab.targetId });
    }

    await waitFor("closed tabs to drop out", async () => {
      const ids = (await control<{ tabs: TabInfo[] }>("GET", "/v1/tabs")).tabs.map((t) => t.tabId);
      return !ids.includes(humanTab.tabId) && !ids.includes(taskTab.tabId);
    });
    await control("DELETE", "/v1/taskspaces/cdp-closed");
    const { tab: another } = await control<{ tab: TabInfo }>("POST", "/v1/tabs", { url: baseUrl, activate: true });
    await control("DELETE", `/v1/tabs/${another.tabId}`);
    assert.ok((await state()).activeTabId);
  });
});
