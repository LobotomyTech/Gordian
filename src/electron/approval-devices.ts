import type {
  App,
  BluetoothDevice,
  BluetoothPairingHandlerHandlerDetails,
  Certificate,
  DisplayMediaRequestHandlerHandlerRequest,
  HIDDevice,
  Response as PairingResponse,
  SerialPort,
  Session,
  Streams,
  USBDevice,
  Video,
  WebContents,
  WebFrameMain
} from "electron";
import { ApprovalError, type ApprovalCenter, type ApprovalContext, type ResolvedBy } from "./approvals.js";
import type { ApprovalDecision } from "./contracts.js";
import { originOf, type ApprovalHost, type ApprovalLookup } from "./downloads.js";

export type DeviceType = "hid" | "serial" | "usb" | "bluetooth";
type GrantedDeviceType = Exclude<DeviceType, "bluetooth">;

/** What an approval lists for a device: never serial numbers or other identifying hardware facts. */
export interface DeviceOption {
  id: string;
  name: string;
}

/** Electron runtime pieces, injected so the decision logic loads (and is tested) outside Electron. */
export interface DeviceRuntime {
  webContentsFromFrame(frame: WebFrameMain): WebContents | undefined;
  getScreenSources(): Promise<Array<Pick<Video, "id" | "name">>>;
}

const CHOOSER_TITLES: Record<DeviceType, string> = {
  hid: "Connect to a HID device",
  serial: "Connect to a serial port",
  usb: "Connect to a USB device",
  bluetooth: "Connect to a Bluetooth device"
};
const PAIR_TITLE = "Pair with a Bluetooth device";
const PAIR_PIN_TITLE = "Enter the PIN to pair a Bluetooth device";
const SCREEN_SHARE_TITLE = "Share your screen";
export const DISPLAY_CAPTURE_PERMISSION = "display-capture";
const SHARED_MEDIA_TYPES = "video";
/** Electron throws on `{}` when video was requested; null is its way to refuse. */
const DENIED_STREAMS = null;
const UNKNOWN_BLUETOOTH_NAME = "Unknown device";
const HEX_ID_WIDTH = 4;
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;
const DEFAULT_CERTIFICATE_SCHEME = "https://";
const MS_PER_SECOND = 1_000;

/** A chooser waiting for an answer; its device list can change while it waits. */
interface LiveChooser {
  partition: string;
  deviceType: DeviceType;
  webContents: WebContents | undefined;
  context: ApprovalContext;
  origin: string;
  options: DeviceOption[];
  approvalId: string;
  answer: (deviceId: string | undefined) => void;
}

type NewChooser = Omit<LiveChooser, "approvalId">;

function hexId(value: number): string {
  return value.toString(16).padStart(HEX_ID_WIDTH, "0");
}

function hidOption(device: HIDDevice): DeviceOption {
  return { id: device.deviceId, name: device.name || `HID device ${hexId(device.vendorId)}:${hexId(device.productId)}` };
}

function usbOption(device: USBDevice): DeviceOption {
  const name = device.productName ?? device.manufacturerName ?? `USB device ${hexId(device.vendorId)}:${hexId(device.productId)}`;
  return { id: device.deviceId, name };
}

function serialOption(port: SerialPort): DeviceOption {
  return { id: port.portId, name: port.displayName ?? port.portName };
}

function bluetoothOption(device: BluetoothDevice): DeviceOption {
  return { id: device.deviceId, name: device.deviceName || UNKNOWN_BLUETOOTH_NAME };
}

function deviceIdOf(device: HIDDevice | SerialPort | USBDevice): string {
  return "portId" in device ? device.portId : device.deviceId;
}

function grantKey(partition: string, origin: string, deviceType: GrantedDeviceType, deviceId: string): string {
  return [partition, origin, deviceType, deviceId].join("\n");
}

function chooserDetail(chooser: Pick<LiveChooser, "deviceType" | "options">): Record<string, string> {
  return { deviceType: chooser.deviceType, devices: JSON.stringify(chooser.options) };
}

function requireListedDevice(deviceId: string | undefined, options: DeviceOption[]): void {
  if (!deviceId) {
    throw new ApprovalError(400, "deviceId is required to connect a device");
  }
  if (!options.some((option) => option.id === deviceId)) {
    throw new ApprovalError(400, `Unknown deviceId: ${deviceId}`);
  }
}

/** A policy "allow" carries no choice, so it takes the first device like Electron's own default. */
function chosenDevice(decision: ApprovalDecision, by: ResolvedBy, options: DeviceOption[]): string | undefined {
  if (decision.decision !== "allow") {
    return undefined;
  }
  return decision.deviceId ?? (by === "policy" ? options[0]?.id : undefined);
}

function pairingResponse(decision: ApprovalDecision, needsPin: boolean): PairingResponse {
  if (decision.decision !== "allow") {
    return { confirmed: false };
  }
  if (!needsPin) {
    return { confirmed: true };
  }
  return decision.promptText ? { confirmed: true, pin: decision.promptText } : { confirmed: false };
}

function describeCertificate(cert: Certificate): Record<string, string | null> {
  const expiry = new Date(cert.validExpiry * MS_PER_SECOND);
  return {
    fingerprint: cert.fingerprint,
    subject: cert.subjectName,
    issuer: cert.issuerName,
    validExpiry: Number.isNaN(expiry.getTime()) ? null : expiry.toISOString()
  };
}

function findCertificate(list: Certificate[], fingerprint: string | undefined): Certificate {
  if (!fingerprint) {
    throw new ApprovalError(400, "certificateFingerprint is required to use a certificate");
  }
  const cert = list.find((item) => item.fingerprint === fingerprint);
  if (!cert) {
    throw new ApprovalError(400, `Unknown certificateFingerprint: ${fingerprint}`);
  }
  return cert;
}

/** Electron may hand over "host:port" instead of a URL; both must name the same site. */
function certificateTarget(raw: string): { host: string; origin: string } {
  const target = SCHEME_PATTERN.test(raw) ? raw : `${DEFAULT_CERTIFICATE_SCHEME}${raw}`;
  try {
    const parsed = new URL(target);
    return { host: parsed.host || raw, origin: originOf(target) };
  } catch {
    // Unparseable input still identifies the requester; show it as-is.
    return { host: raw, origin: raw };
  }
}

/**
 * Routes device choosers (HID, serial, USB, Bluetooth), Bluetooth pairing, client-certificate
 * selection and screen sharing into the ApprovalCenter, so none of them shows native UI or is
 * answered silently.
 */
export class DeviceApprovals {
  /** Devices a page was given: Electron stops remembering them once a permission handler is set. */
  private readonly grants = new Set<string>();
  private readonly choosers = new Set<LiveChooser>();
  private appAttached = false;

  constructor(
    private readonly center: ApprovalCenter,
    private readonly host: ApprovalHost,
    private readonly runtime: DeviceRuntime
  ) {}

  attachSession(partition: string, ses: Session): void {
    ses.on("select-hid-device", (event, details, callback) => {
      event.preventDefault();
      const webContents = this.webContentsOf(details.frame);
      this.openChooser(
        this.newChooser(partition, "hid", webContents, details.frame, details.deviceList.map(hidOption), (id) =>
          id ? callback(id) : callback()
        )
      );
    });
    ses.on("select-usb-device", (event, details, callback) => {
      event.preventDefault();
      const webContents = this.webContentsOf(details.frame);
      this.openChooser(
        this.newChooser(partition, "usb", webContents, details.frame, details.deviceList.map(usbOption), (id) =>
          id ? callback(id) : callback()
        )
      );
    });
    ses.on("select-serial-port", (event, ports, webContents, callback) => {
      event.preventDefault();
      this.openChooser(
        this.newChooser(partition, "serial", webContents, null, ports.map(serialOption), (id) => callback(id ?? ""))
      );
    });
    this.watchDeviceChanges(partition, ses);
    ses.setDevicePermissionHandler((details) =>
      this.grants.has(grantKey(partition, originOf(details.origin), details.deviceType, deviceIdOf(details.device)))
    );
    ses.setDisplayMediaRequestHandler((request, callback) => this.onDisplayMedia(partition, request, callback));
    // Only Windows and Linux builds expose pairing; macOS pairs through the system on its own.
    if (typeof ses.setBluetoothPairingHandler === "function") {
      ses.setBluetoothPairingHandler((details, callback) => this.onBluetoothPairing(partition, details, callback));
    }
  }

  attachTab(tabId: string, wc: WebContents): void {
    wc.on("select-bluetooth-device", (event, devices, callback) => {
      event.preventDefault();
      this.onBluetoothDevices(tabId, wc, devices.map(bluetoothOption), callback);
    });
    wc.once("destroyed", () => {
      for (const chooser of [...this.choosers]) {
        if (chooser.webContents === wc) {
          this.choosers.delete(chooser);
        }
      }
    });
  }

  /** The app-wide certificate event covers every tab and session, so it is wired once. */
  attachApp(app: App): void {
    if (this.appAttached) {
      return;
    }
    this.appAttached = true;
    app.on("select-client-certificate", (event, webContents, url, list, callback) => {
      event.preventDefault();
      this.onClientCertificate(webContents, url, list, callback);
    });
  }

  private newChooser(
    partition: string,
    deviceType: DeviceType,
    webContents: WebContents | undefined,
    frame: WebFrameMain | null,
    options: DeviceOption[],
    answer: (deviceId: string | undefined) => void,
    context: ApprovalContext = this.contextOf(partition, webContents)
  ): NewChooser {
    const origin = this.topOrigin(webContents, frame);
    return { partition, deviceType, webContents, context, origin, options, answer };
  }

  private openChooser(chooser: NewChooser): void {
    const live: LiveChooser = { ...chooser, approvalId: "" };
    const pending = this.center.submit({
      kind: "device",
      context: chooser.context,
      origin: chooser.origin,
      title: CHOOSER_TITLES[chooser.deviceType],
      detail: chooserDetail(live),
      validate: (decision) => requireListedDevice(decision.deviceId, live.options),
      apply: (decision, by) => this.answerChooser(live, chosenDevice(decision, by, live.options))
    });
    if (pending) {
      live.approvalId = pending.id;
      this.choosers.add(live);
    }
  }

  private answerChooser(chooser: LiveChooser, deviceId: string | undefined): void {
    this.choosers.delete(chooser);
    if (deviceId && chooser.deviceType !== "bluetooth") {
      this.grants.add(grantKey(chooser.partition, chooser.origin, chooser.deviceType, deviceId));
    }
    chooser.answer(deviceId);
  }

  /** Keeps the same approval id while the list changes, so an answer already sent still applies. */
  private refreshChooser(chooser: LiveChooser, options: DeviceOption[]): boolean {
    chooser.options = options;
    if (this.center.updateDetail(chooser.approvalId, chooserDetail(chooser))) {
      return true;
    }
    this.choosers.delete(chooser);
    return false;
  }

  /**
   * A Bluetooth scan reports the growing list many times for one request. The first report opens
   * the approval; later ones refresh it in place and take over the newest callback.
   */
  private onBluetoothDevices(
    tabId: string,
    wc: WebContents,
    options: DeviceOption[],
    callback: (deviceId: string) => void
  ): void {
    const answer = (id: string | undefined): void => callback(id ?? "");
    const scanning = [...this.choosers].find((c) => c.deviceType === "bluetooth" && c.webContents === wc);
    if (scanning) {
      scanning.answer = answer;
      if (this.refreshChooser(scanning, options)) {
        return;
      }
    }
    // Bluetooth choosers are per tab and leave no grant behind, so no partition is needed.
    const context = this.host.contextFor({ tabId });
    this.openChooser(this.newChooser("", "bluetooth", wc, null, options, answer, context));
  }

  private watchDeviceChanges(partition: string, ses: Session): void {
    const change = (type: GrantedDeviceType, wc: WebContents | undefined, option: DeviceOption, added: boolean) => {
      for (const chooser of [...this.choosers]) {
        const sameTab = !wc || !chooser.webContents || chooser.webContents === wc;
        if (chooser.partition !== partition || chooser.deviceType !== type || !sameTab) {
          continue;
        }
        const rest = chooser.options.filter((item) => item.id !== option.id);
        this.refreshChooser(chooser, added ? [...rest, option] : rest);
      }
    };
    ses.on("hid-device-added", (_e, d) => change("hid", this.webContentsOf(d.frame), hidOption(d.device), true));
    ses.on("hid-device-removed", (_e, d) => change("hid", this.webContentsOf(d.frame), hidOption(d.device), false));
    ses.on("usb-device-added", (_e, device, wc) => change("usb", wc, usbOption(device), true));
    ses.on("usb-device-removed", (_e, device, wc) => change("usb", wc, usbOption(device), false));
    ses.on("serial-port-added", (_e, port, wc) => change("serial", wc, serialOption(port), true));
    ses.on("serial-port-removed", (_e, port, wc) => change("serial", wc, serialOption(port), false));
    ses.on("hid-device-revoked", (_e, d) => this.revoke(partition, "hid", d.device.deviceId, d.origin));
    ses.on("usb-device-revoked", (_e, d) => this.revoke(partition, "usb", d.device.deviceId, d.origin));
    ses.on("serial-port-revoked", (_e, d) => this.revoke(partition, "serial", d.port.portId, d.origin));
  }

  /** `forget()` from the page; without an origin every site in the profile loses the device. */
  private revoke(partition: string, deviceType: GrantedDeviceType, deviceId: string, origin: string | undefined): void {
    if (origin) {
      this.grants.delete(grantKey(partition, originOf(origin), deviceType, deviceId));
      return;
    }
    const suffix = `\n${deviceType}\n${deviceId}`;
    for (const key of [...this.grants]) {
      if (key.startsWith(`${partition}\n`) && key.endsWith(suffix)) {
        this.grants.delete(key);
      }
    }
  }

  private onBluetoothPairing(
    partition: string,
    details: BluetoothPairingHandlerHandlerDetails,
    callback: (response: PairingResponse) => void
  ): void {
    const webContents = this.webContentsOf(details.frame);
    const needsPin = details.pairingKind === "providePin";
    this.center.submit({
      kind: "device",
      context: this.contextOf(partition, webContents),
      origin: this.topOrigin(webContents, details.frame),
      title: needsPin ? PAIR_PIN_TITLE : PAIR_TITLE,
      detail: {
        deviceType: "bluetooth",
        deviceId: details.deviceId,
        pairingKind: details.pairingKind,
        // The code both devices display; the person compares it, so it is not a secret.
        ...(details.pairingKind === "confirmPin" ? { pin: details.pin ?? null } : {})
      },
      validate: (decision) => {
        if (needsPin && !decision.promptText) {
          throw new ApprovalError(400, "promptText with the PIN is required to pair this device");
        }
      },
      // The PIN goes straight to Chromium; it is never stored or logged here.
      apply: (decision) => callback(pairingResponse(decision, needsPin))
    });
  }

  private onClientCertificate(
    webContents: WebContents | null,
    url: string,
    list: Certificate[],
    callback: (certificate?: Certificate) => void
  ): void {
    if (list.length === 0) {
      // Nothing to choose from: continue without a certificate, as Chrome does.
      callback();
      return;
    }
    const target = certificateTarget(url);
    this.center.submit({
      kind: "client-certificate",
      context: this.contextOf(undefined, webContents ?? undefined),
      origin: target.origin,
      title: `Choose a certificate for ${target.host}`,
      detail: { host: target.host, certificates: JSON.stringify(list.map(describeCertificate)) },
      validate: (decision) => {
        findCertificate(list, decision.certificateFingerprint);
      },
      apply: (decision, by) => {
        if (decision.decision !== "allow") {
          callback();
          return;
        }
        // A policy "allow" has no choice attached; it takes the first one like Electron's default.
        const fingerprint = decision.certificateFingerprint ?? (by === "policy" ? list[0]?.fingerprint : undefined);
        callback(findCertificate(list, fingerprint));
      }
    });
  }

  private onDisplayMedia(
    partition: string,
    request: DisplayMediaRequestHandlerHandlerRequest,
    callback: (streams: Streams | null) => void
  ): void {
    const webContents = this.webContentsOf(request.frame);
    this.center.submit({
      kind: "permission",
      context: this.contextOf(partition, webContents),
      origin: originOf(request.securityOrigin || request.frame?.url),
      title: SCREEN_SHARE_TITLE,
      detail: { permission: DISPLAY_CAPTURE_PERMISSION, mediaTypes: SHARED_MEDIA_TYPES },
      apply: (decision) => {
        if (decision.decision === "allow") {
          this.shareFirstScreen(callback);
        } else {
          callback(DENIED_STREAMS);
        }
      }
    });
  }

  /** Screens are listed only after an allow, because listing them can raise a system privacy prompt. */
  private shareFirstScreen(callback: (streams: Streams | null) => void): void {
    this.runtime.getScreenSources().then(
      (sources) => {
        const screen = sources[0];
        if (!screen) {
          console.warn("[approvals] No screen is available to share");
        }
        this.deliverStreams(callback, screen ? { video: { id: screen.id, name: screen.name } } : DENIED_STREAMS);
      },
      (err: unknown) => {
        console.warn("[approvals] Cannot list screens to share:", err);
        this.deliverStreams(callback, DENIED_STREAMS);
      }
    );
  }

  private deliverStreams(callback: (streams: Streams | null) => void, streams: Streams | null): void {
    try {
      callback(streams);
    } catch (err) {
      console.warn("[approvals] The page no longer waits for screen sharing:", err);
    }
  }

  private webContentsOf(frame: WebFrameMain | null | undefined): WebContents | undefined {
    if (!frame) {
      return undefined;
    }
    try {
      return this.runtime.webContentsFromFrame(frame);
    } catch (err) {
      console.warn("[approvals] Cannot find the tab of a requesting frame:", err);
      return undefined;
    }
  }

  /** Device access is granted to the top-level site, the same origin Chromium checks later. */
  private topOrigin(webContents: WebContents | undefined, frame: WebFrameMain | null): string {
    return originOf(webContents?.getURL() ?? frame?.top?.url ?? frame?.url);
  }

  private contextOf(partition: string | undefined, webContents: WebContents | undefined): ApprovalContext {
    const lookup: ApprovalLookup = {};
    if (partition) {
      lookup.partition = partition;
    }
    if (webContents) {
      lookup.webContents = webContents;
    }
    return this.host.contextFor(lookup);
  }
}
