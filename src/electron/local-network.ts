import { app } from "electron";

/**
 * macOS 15+ gates any app-originated LAN unicast, multicast or link-local traffic behind the
 * "Local Network" privacy prompt. Stock Chromium/Electron trips it in three ways even when the
 * page only talks to public hosts:
 *
 * 1. The built-in async DNS client queries the LAN resolver (e.g. a 192.168.x.x router) directly
 *    instead of going through the system resolver daemon, which is exempt.
 * 2. WebRTC ICE gathering binds UDP sockets on every interface (LAN, link-local, VPN, bridges).
 * 3. WebRTC hides host candidates behind mDNS names, which binds *:5353 and multicasts.
 *
 * A browser that agents drive unattended must never block on a system dialog, so Gordian keeps
 * all network traffic on the default public route and leaves name resolution to the OS.
 */
export const WEBRTC_IP_HANDLING_POLICY = "default_public_interface_only";

const LOCAL_NETWORK_DISCOVERY_FEATURES: readonly string[] = ["WebRtcHideLocalIpsWithMdns"];

/** Must run before the `ready` event: Chromium reads feature switches at startup. */
export function applyLocalNetworkSwitches(): void {
  app.commandLine.appendSwitch("disable-features", LOCAL_NETWORK_DISCOVERY_FEATURES.join(","));
  // Process-wide default so WebRTC never enumerates LAN/VPN interfaces, even for contents
  // created through CDP before any per-WebContents policy could be applied.
  app.commandLine.appendSwitch("force-webrtc-ip-handling-policy", WEBRTC_IP_HANDLING_POLICY);
}

/** Must run after the `ready` event (Electron requirement for configureHostResolver). */
export function applyLocalNetworkRuntimePolicy(): void {
  app.configureHostResolver({ enableBuiltInResolver: false });
  app.on("web-contents-created", (_event, contents) => {
    contents.setWebRTCIPHandlingPolicy(WEBRTC_IP_HANDLING_POLICY);
  });
}
