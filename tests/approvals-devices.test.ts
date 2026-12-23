import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { App, Certificate, Session, WebContents } from "electron";
import { DeviceApprovals, type DeviceRuntime } from "../src/electron/approval-devices.js";
import { ApprovalCenter, ApprovalError, type ApprovalContext } from "../src/electron/approvals.js";
import type { ApprovalLookup } from "../src/electron/downloads.js";

const PARTITION = "persist:gordian-default";
const SITE = "https://devices.example";
const OTHER_SITE = "https://other.example";
const AGENT: ApprovalContext = { tabId: "tab_a", spaceId: "ts_1", profileId: "default", agent: true };
const HUMAN: ApprovalContext = { tabId: "tab_h", spaceId: null, profileId: "default", agent: false };
const SHORT_TIMEOUT_MS = 40;
const TIMEOUT_SETTLE_MS = 150;

type Handler = (...args: never[]) => unknown;

class FakeSession extends EventEmitter {
  devicePermission: Handler | undefined;
  displayMedia: Handler | undefined;
  pairing: Handler | undefined;
  setDevicePermissionHandler(handler: Handler): void {
    this.devicePermission = handler;
  }
  setDisplayMediaRequestHandler(handler: Handler, opts?: unknown): void {
    assert.equal(opts, undefined, "the system picker must not be requested");
    this.displayMedia = handler;
  }
  setBluetoothPairingHandler(handler: Handler): void {
    this.pairing = handler;
  }
}

class FakeWebContents extends EventEmitter {
  constructor(private readonly url: string) {
    super();
  }
  getURL(): string {
    return this.url;
  }
}

class FakeEvent {
  prevented = false;
  preventDefault(): void {
    this.prevented = true;
  }
}

/** Records every callback invocation with its exact argument list. */
function recorder() {
  const calls: unknown[][] = [];
  return { calls, fn: (...args: unknown[]) => void calls.push(args) };
}

function statusOf(fn: () => unknown): number | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof ApprovalError ? err.status : -1;
  }
  return undefined;
}

const HID_DEVICES = [
  { deviceId: "hid-1", name: "Security Key", vendorId: 0x1050, productId: 0x0407, serialNumber: "SN-SECRET", collections: [] },
  { deviceId: "hid-2", name: "", vendorId: 0x046d, productId: 0xc52b, collections: [] }
];

function certificate(fingerprint: string, subjectName: string): Certificate {
  return { fingerprint, subjectName, issuerName: "Example CA", validExpiry: 1_900_000_000, data: "PEM" } as Certificate;
}

interface Harness {
  center: ApprovalCenter;
  devices: DeviceApprovals;
  ses: FakeSession;
  wc: FakeWebContents;
  app: EventEmitter;
  screenCalls: number;
  lookups: ApprovalLookup[];
}

function harness(stateDir: string, context: ApprovalContext, screens: DeviceRuntime["getScreenSources"]): Harness {
  const center = new ApprovalCenter(stateDir);
  const wc = new FakeWebContents(`${SITE}/page`);
  const lookups: ApprovalLookup[] = [];
  const state = { screenCalls: 0 };
  const runtime: DeviceRuntime = {
    webContentsFromFrame: () => wc as unknown as WebContents,
    getScreenSources: () => {
      state.screenCalls += 1;
      return screens();
    }
  };
  const devices = new DeviceApprovals(center, { contextFor: (lookup) => (lookups.push(lookup), context) }, runtime);
  const ses = new FakeSession();
  const app = new EventEmitter();
  devices.attachSession(PARTITION, ses as unknown as Session);
  devices.attachTab(context.tabId ?? "tab", wc as unknown as WebContents);
  devices.attachApp(app as unknown as App);
  return {
    center,
    devices,
    ses,
    wc,
    app,
    lookups,
    get screenCalls() {
      return state.screenCalls;
    }
  };
}

const NO_SCREENS = async () => [];

describe("device, certificate and screen-share approvals", () => {
  let stateDir = "";

  before(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "gordian-approvals-devices-"));
  });

  after(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  function openHidChooser(h: Harness) {
    const event = new FakeEvent();
    const cb = recorder();
    h.ses.emit("select-hid-device", event, { deviceList: HID_DEVICES, frame: { url: `${SITE}/page` } }, cb.fn);
    assert.equal(event.prevented, true, "the native chooser is suppressed");
    return cb;
  }

  it("denies device choosers on agent pages by default without an answer to wait for", () => {
    const h = harness(stateDir, AGENT, NO_SCREENS);
    const cb = openHidChooser(h);
    assert.deepEqual(cb.calls, [[]], "callback() with no id cancels the request");
    assert.equal(h.center.list().length, 0);
    const [entry] = h.center.history(1);
    assert.equal(entry?.kind, "device");
    assert.equal(entry?.decision, "deny");
    assert.equal(entry?.resolvedBy, "policy");
  });

  it("asks on human pages and connects the device chosen by id", () => {
    const h = harness(stateDir, HUMAN, NO_SCREENS);
    const cb = openHidChooser(h);
    const [pending] = h.center.list();
    assert.ok(pending);
    assert.equal(pending.title, "Connect to a HID device");
    assert.equal(pending.origin, SITE);
    assert.equal(pending.detail.deviceType, "hid");
    assert.equal(String(pending.detail.devices).includes("SN-SECRET"), false, "serial numbers stay private");
    assert.deepEqual(JSON.parse(String(pending.detail.devices)), [
      { id: "hid-1", name: "Security Key" },
      { id: "hid-2", name: "HID device 046d:c52b" }
    ]);

    assert.equal(statusOf(() => h.center.resolve(pending.id, { decision: "allow" }, "agent")), 400);
    assert.equal(statusOf(() => h.center.resolve(pending.id, { decision: "allow", deviceId: "nope" }, "agent")), 400);
    assert.equal(h.center.list().length, 1, "an invalid answer keeps the request open");
    assert.equal(cb.calls.length, 0);

    h.center.resolve(pending.id, { decision: "allow", deviceId: "hid-2" }, "agent");
    assert.deepEqual(cb.calls, [["hid-2"]]);

    const check = h.ses.devicePermission as (details: unknown) => boolean;
    const hid2 = { deviceType: "hid", origin: SITE, device: HID_DEVICES[1] };
    assert.equal(check(hid2), true, "the chosen device stays usable for the site");
    assert.equal(check({ ...hid2, origin: OTHER_SITE }), false, "other sites do not inherit it");
    assert.equal(check({ deviceType: "hid", origin: SITE, device: HID_DEVICES[0] }), false);

    h.ses.emit("hid-device-revoked", new FakeEvent(), { device: HID_DEVICES[1], origin: SITE });
    assert.equal(check(hid2), false, "forget() removes the grant");
  });

  it("cancels on deny and on timeout with the callback form of each device type", async () => {
    const h = harness(stateDir, HUMAN, NO_SCREENS);
    const usb = recorder();
    h.ses.emit(
      "select-usb-device",
      new FakeEvent(),
      { deviceList: [{ deviceId: "usb-1", productName: "Plotter", vendorId: 1, productId: 2 }], frame: null },
      usb.fn
    );
    const usbApproval = h.center.list()[0]!;
    assert.equal(usbApproval.title, "Connect to a USB device");
    h.center.resolve(usbApproval.id, { decision: "deny" }, "human");
    assert.deepEqual(usb.calls, [[]]);

    const dir = await mkdtemp(path.join(os.tmpdir(), "gordian-approvals-devices-timeout-"));
    const timed = harness(dir, HUMAN, NO_SCREENS);
    await timed.center.setPolicy({ timeoutMs: SHORT_TIMEOUT_MS });
    const serial = recorder();
    const ports = [{ portId: "port-1", portName: "cu.usbserial", displayName: "Arduino", serialNumber: "SN-PORT" }];
    timed.ses.emit("select-serial-port", new FakeEvent(), ports, timed.wc, serial.fn);
    const pending = timed.center.list()[0]!;
    assert.equal(String(pending.detail.devices).includes("SN-PORT"), false);
    await new Promise((resolve) => setTimeout(resolve, TIMEOUT_SETTLE_MS));
    assert.deepEqual(serial.calls, [[""]], "serial ports cancel with an empty id");
    assert.equal(timed.center.history(1)[0]?.resolvedBy, "timeout");
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps one approval while devices appear, and a policy allow takes the first device", async () => {
    const h = harness(stateDir, HUMAN, NO_SCREENS);
    const cb = recorder();
    h.ses.emit("select-hid-device", new FakeEvent(), { deviceList: [], frame: null }, cb.fn);
    const pending = h.center.list()[0]!;
    h.ses.emit("hid-device-added", new FakeEvent(), { device: HID_DEVICES[0], frame: null });
    const [updated] = h.center.list();
    assert.equal(updated?.id, pending.id);
    assert.deepEqual(JSON.parse(String(updated?.detail.devices)), [{ id: "hid-1", name: "Security Key" }]);
    h.center.resolve(pending.id, { decision: "allow", deviceId: "hid-1" }, "human");
    assert.deepEqual(cb.calls, [["hid-1"]]);

    const dir = await mkdtemp(path.join(os.tmpdir(), "gordian-approvals-devices-allow-"));
    const allowing = harness(dir, AGENT, NO_SCREENS);
    await allowing.center.setPolicy({ agent: { device: "allow" } } as never);
    const first = openHidChooser(allowing);
    assert.deepEqual(first.calls, [["hid-1"]]);
    await rm(dir, { recursive: true, force: true });
  });

  it("refreshes a Bluetooth scan in place and answers through the newest callback", () => {
    const h = harness(stateDir, HUMAN, NO_SCREENS);
    const early = recorder();
    const late = recorder();
    const event = new FakeEvent();
    h.wc.emit("select-bluetooth-device", event, [], early.fn);
    assert.equal(event.prevented, true, "Electron would otherwise pick the first device itself");
    const pending = h.center.list()[0]!;
    assert.equal(pending.title, "Connect to a Bluetooth device");
    assert.deepEqual(h.lookups.at(-1), { tabId: HUMAN.tabId });

    h.wc.emit("select-bluetooth-device", new FakeEvent(), [{ deviceId: "bt-1", deviceName: "" }], late.fn);
    assert.equal(h.center.list().length, 1, "the scan does not open a second approval");
    assert.deepEqual(JSON.parse(String(h.center.list()[0]?.detail.devices)), [{ id: "bt-1", name: "Unknown device" }]);
    h.center.resolve(pending.id, { decision: "allow", deviceId: "bt-1" }, "agent");
    assert.deepEqual(early.calls, []);
    assert.deepEqual(late.calls, [["bt-1"]]);

    const denied = harness(stateDir, AGENT, NO_SCREENS);
    const cancel = recorder();
    denied.wc.emit("select-bluetooth-device", new FakeEvent(), [{ deviceId: "bt-1", deviceName: "Watch" }], cancel.fn);
    assert.deepEqual(cancel.calls, [[""]]);
  });

  it("routes Bluetooth pairing confirmations and PINs through approvals", () => {
    const h = harness(stateDir, HUMAN, NO_SCREENS);
    const pair = h.ses.pairing as (details: unknown, callback: (response: unknown) => void) => void;
    const confirm = recorder();
    pair({ deviceId: "bt-1", pairingKind: "confirmPin", pin: "123456", frame: null }, confirm.fn);
    const confirmApproval = h.center.list()[0]!;
    assert.equal(confirmApproval.detail.pin, "123456");
    h.center.resolve(confirmApproval.id, { decision: "allow" }, "human");
    assert.deepEqual(confirm.calls, [[{ confirmed: true }]]);

    const provide = recorder();
    pair({ deviceId: "bt-1", pairingKind: "providePin", frame: null }, provide.fn);
    const pinApproval = h.center.list()[0]!;
    assert.equal(pinApproval.title, "Enter the PIN to pair a Bluetooth device");
    assert.equal(statusOf(() => h.center.resolve(pinApproval.id, { decision: "allow" }, "agent")), 400);
    h.center.resolve(pinApproval.id, { decision: "allow", promptText: "0000" }, "agent");
    assert.deepEqual(provide.calls, [[{ confirmed: true, pin: "0000" }]]);
    assert.equal(JSON.stringify(h.center.history()).includes("0000"), false, "the PIN is not recorded");

    const refused = recorder();
    pair({ deviceId: "bt-1", pairingKind: "confirm", frame: null }, refused.fn);
    h.center.resolve(h.center.list()[0]!.id, { decision: "deny" }, "human");
    assert.deepEqual(refused.calls, [[{ confirmed: false }]]);
  });

  it("asks which client certificate to use and never picks one silently", () => {
    const h = harness(stateDir, HUMAN, NO_SCREENS);
    const certs = [certificate("sha256/AAA", "Alice"), certificate("sha256/BBB", "Bob")];
    const pick = recorder();
    const event = new FakeEvent();
    h.app.emit("select-client-certificate", event, h.wc, "client.example:443", certs, pick.fn);
    assert.equal(event.prevented, true, "Electron would otherwise use the first certificate");
    const pending = h.center.list()[0]!;
    assert.equal(pending.kind, "client-certificate");
    assert.equal(pending.title, "Choose a certificate for client.example");
    assert.equal(pending.origin, "https://client.example");
    assert.deepEqual(JSON.parse(String(pending.detail.certificates))[1], {
      fingerprint: "sha256/BBB",
      subject: "Bob",
      issuer: "Example CA",
      validExpiry: new Date(1_900_000_000_000).toISOString()
    });
    assert.equal(String(pending.detail.certificates).includes("PEM"), false);
    assert.equal(statusOf(() => h.center.resolve(pending.id, { decision: "allow" }, "agent")), 400);
    const unknown = { decision: "allow" as const, certificateFingerprint: "sha256/ZZZ" };
    assert.equal(statusOf(() => h.center.resolve(pending.id, unknown, "agent")), 400);
    h.center.resolve(pending.id, { decision: "allow", certificateFingerprint: "sha256/BBB" }, "agent");
    assert.deepEqual(pick.calls, [[certs[1]]]);

    const refuse = recorder();
    h.app.emit("select-client-certificate", new FakeEvent(), h.wc, "https://client.example/login", certs, refuse.fn);
    h.center.resolve(h.center.list()[0]!.id, { decision: "deny" }, "human");
    assert.deepEqual(refuse.calls, [[]], "callback() continues without a certificate");

    const none = recorder();
    h.app.emit("select-client-certificate", new FakeEvent(), null, "https://client.example/", [], none.fn);
    assert.deepEqual(none.calls, [[]]);
    assert.equal(h.center.list().length, 0, "nothing to choose, nothing to ask");

    h.devices.attachApp(h.app as unknown as App);
    assert.equal(h.app.listenerCount("select-client-certificate"), 1, "the app-wide listener is wired once");
  });

  it("refuses client certificates on agent pages by default", () => {
    const h = harness(stateDir, AGENT, NO_SCREENS);
    const pick = recorder();
    h.app.emit("select-client-certificate", new FakeEvent(), h.wc, "https://client.example/", [certificate("sha256/A", "A")], pick.fn);
    assert.deepEqual(pick.calls, [[]]);
    assert.equal(h.center.history(1)[0]?.kind, "client-certificate");
  });

  it("shares a screen only after an allow and never lists screens otherwise", async () => {
    const agent = harness(stateDir, AGENT, NO_SCREENS);
    const share = agent.ses.displayMedia as (request: unknown, callback: (streams: unknown) => void) => void;
    const denied = recorder();
    share({ frame: { url: SITE }, securityOrigin: SITE, videoRequested: true, audioRequested: false, userGesture: true }, denied.fn);
    assert.deepEqual(denied.calls, [[null]]);
    assert.equal(agent.screenCalls, 0);
    assert.equal(agent.center.history(1)[0]?.detail.permission, "display-capture");

    const human = harness(stateDir, HUMAN, async () => [{ id: "screen:1:0", name: "Entire screen" }]);
    const humanShare = human.ses.displayMedia as typeof share;
    const granted = recorder();
    humanShare({ frame: null, securityOrigin: SITE, videoRequested: true, audioRequested: true, userGesture: true }, granted.fn);
    const pending = human.center.list()[0]!;
    assert.equal(pending.title, "Share your screen");
    assert.equal(human.screenCalls, 0, "screens are not listed while the request waits");
    human.center.resolve(pending.id, { decision: "allow" }, "human");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(granted.calls, [[{ video: { id: "screen:1:0", name: "Entire screen" } }]]);

    const broken = harness(stateDir, HUMAN, async () => {
      throw new Error("screen capture unavailable");
    });
    const failed = recorder();
    (broken.ses.displayMedia as typeof share)({ frame: null, securityOrigin: SITE }, failed.fn);
    broken.center.resolve(broken.center.list()[0]!.id, { decision: "allow" }, "human");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(failed.calls, [[null]]);
  });
});
