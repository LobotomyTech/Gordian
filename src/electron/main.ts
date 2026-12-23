import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { app, ipcMain, nativeTheme } from "electron";
import { GordianBrowserEngine, resolveElectronAssetPaths } from "./browser-engine.js";
import { GordianControlServer } from "./control-server.js";
import { registerInternalScheme } from "./internal-pages.js";
import { applyLocalNetworkRuntimePolicy, applyLocalNetworkSwitches } from "./local-network.js";
import { installAppMenu } from "./menu.js";
import { installMainProcessErrorGuards } from "./process-guards.js";
import { registerSettingsIpc } from "./settings-ipc.js";
import type { DesktopStateRecord, TaskOwnership } from "./types.js";

function readArgValue(name: string): string | undefined {
  const prefix = `${name}=`;
  for (let i = 0; i < process.argv.length; i += 1) {
    const arg = process.argv[i]!;
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length);
    }
    if (arg === name && i + 1 < process.argv.length) {
      return process.argv[i + 1];
    }
  }
  return undefined;
}

function hasArgFlag(name: string): boolean {
  return process.argv.includes(name);
}

const stateDir =
  readArgValue("--state-dir") ??
  process.env.GORDIAN_STATE_DIR ??
  path.join(os.homedir(), ".gordian");

const cdpPort = Number.parseInt(
  readArgValue("--remote-debugging-port") ??
    readArgValue("--cdp-port") ??
    process.env.GORDIAN_CDP_PORT ??
    "9333",
  10
);

const controlPort = Number.parseInt(
  readArgValue("--control-port") ?? process.env.GORDIAN_CONTROL_PORT ?? "0",
  10
);

const headless = hasArgFlag("--headless") || process.env.GORDIAN_HEADLESS === "1";

/** The CLI, daemon and MCP server always pass --control-port; a person opening Gordian.app does not. */
function isAgentLaunch(argv: readonly string[]): boolean {
  return argv.some((arg) => arg === "--control-port" || arg.startsWith("--control-port="));
}
const launchedByAgent = isAgentLaunch(process.argv);
const userDataDir = path.join(stateDir, "electron-data");

installMainProcessErrorGuards(stateDir);

app.setName("Gordian");
app.setPath("userData", userDataDir);
app.commandLine.appendSwitch("remote-debugging-port", String(cdpPort));
app.commandLine.appendSwitch("disable-blink-features", "AutomationControlled");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
applyLocalNetworkSwitches();
registerInternalScheme();

nativeTheme.themeSource = "dark";

const gotSingleInstanceLock = app.requestSingleInstanceLock({ stateDir });
if (!gotSingleInstanceLock) {
  app.quit();
}

async function fetchBrowserWebSocketUrl(port: number, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) {
        const json = (await res.json()) as { webSocketDebuggerUrl?: string };
        if (json.webSocketDebuggerUrl) {
          return json.webSocketDebuggerUrl;
        }
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(
    `Failed to resolve Electron CDP WebSocket URL on port ${port}: ${String(lastError)}`
  );
}

async function removeStateIfOwned(filePath: string, pid: number): Promise<void> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as { pid?: number };
    if (parsed.pid === pid) {
      await rm(filePath, { force: true });
    }
  } catch {
    // Ignore missing or concurrently replaced state files.
  }
}

let activeEngine: GordianBrowserEngine | undefined;
let activeServer: GordianControlServer | undefined;

app.on("second-instance", (_event, argv) => {
  // A duplicate agent launch must not pull the window forward; a person re-opening the app should.
  if (!isAgentLaunch(argv)) {
    activeEngine?.focusWindow();
  }
});

app.on("activate", () => {
  activeEngine?.focusWindow();
});

app.on("window-all-closed", () => {
  app.quit();
});

app.on("before-quit", () => {
  activeEngine?.background.markQuitting();
  const desktopFile = path.join(stateDir, "desktop.json");
  const daemonFile = path.join(stateDir, "daemon.json");
  void activeServer?.stop();
  void removeStateIfOwned(desktopFile, process.pid);
  void removeStateIfOwned(daemonFile, process.pid);
});

async function bootstrap(): Promise<void> {
  await mkdir(stateDir, { recursive: true });
  await mkdir(userDataDir, { recursive: true });

  const webSocketDebuggerUrl = await fetchBrowserWebSocketUrl(cdpPort);
  const { rendererDir, preloadPath } = resolveElectronAssetPaths(import.meta.url);

  const engine = new GordianBrowserEngine({
    stateDir,
    cdpPort,
    webSocketDebuggerUrl,
    controlUrl: "",
    headless,
    launchInactive: launchedByAgent,
    agentDriven: launchedByAgent,
    rendererDir,
    preloadPath
  });
  activeEngine = engine;

  registerIpcHandlers(engine);
  installAppMenu(engine);
  await engine.init();
  registerSettingsIpc(engine);

  const controlServer = new GordianControlServer({
    engine,
    port: Number.isFinite(controlPort) ? controlPort : 0,
    stateDir,
    cdpPort,
    webSocketDebuggerUrl,
    onQuitRequested: () => app.quit()
  });
  activeServer = controlServer;
  const controlUrl = await controlServer.start();

  const desktopRecord: DesktopStateRecord = {
    pid: process.pid,
    controlPort: controlServer.port,
    controlUrl,
    cdpPort,
    webSocketDebuggerUrl,
    stateDir,
    userDataDir,
    executablePath: process.execPath,
    headless,
    startedAt: new Date().toISOString(),
    engine: "electron"
  };

  await writeFile(
    path.join(stateDir, "desktop.json"),
    JSON.stringify(desktopRecord, null, 2),
    "utf8"
  );
  // Mirror into daemon.json so existing CLI/SDK consumers seamlessly attach to Electron Gordian.
  await writeFile(
    path.join(stateDir, "daemon.json"),
    JSON.stringify(
      {
        pid: desktopRecord.pid,
        webSocketDebuggerUrl: desktopRecord.webSocketDebuggerUrl,
        userDataDir: desktopRecord.userDataDir,
        executablePath: desktopRecord.executablePath,
        headless: desktopRecord.headless,
        channel: "electron-builtin",
        startedAt: desktopRecord.startedAt,
        controlUrl: desktopRecord.controlUrl,
        controlPort: desktopRecord.controlPort,
        cdpPort: desktopRecord.cdpPort,
        engine: "electron"
      },
      null,
      2
    ),
    "utf8"
  );

  // Machine-readable readiness line for test harnesses & CLI launcher.
  process.stdout.write(`GORDIAN_READY ${JSON.stringify(desktopRecord)}\n`);
}

function registerIpcHandlers(engine: GordianBrowserEngine): void {
  ipcMain.handle("gordian:get-state", () => engine.getStateSnapshot());
  ipcMain.handle("gordian:toggle-sidebar", () => engine.toggleSidebar());

  ipcMain.handle("gordian:tab:create", (_event, url?: string) => {
    const state = engine.getStateSnapshot();
    return engine.createTab({
      ...(url !== undefined ? { url } : {}),
      profileId: state.activeProfileId,
      spaceId: state.activeSpaceId,
      activate: true
    });
  });

  ipcMain.handle("gordian:tab:activate", (_event, tabId: string) => engine.activateTab(tabId));
  ipcMain.handle("gordian:tab:close", (_event, tabId: string) => engine.closeTab(tabId));
  ipcMain.handle("gordian:tab:navigate", (_event, tabId: string, url: string) =>
    engine.navigateTab(tabId, url)
  );
  ipcMain.handle("gordian:tab:back", (_event, tabId: string) => engine.goBack(tabId));
  ipcMain.handle("gordian:tab:forward", (_event, tabId: string) => engine.goForward(tabId));
  ipcMain.handle("gordian:tab:reload", (_event, tabId: string) => engine.reloadTab(tabId));

  ipcMain.handle("gordian:profile:create", (_event, name: string) =>
    engine.createProfile(name, true)
  );
  ipcMain.handle("gordian:profile:switch", (_event, profileId: string) =>
    engine.switchProfile(profileId)
  );
  ipcMain.handle("gordian:profile:delete", (_event, profileId: string) =>
    engine.deleteProfile(profileId)
  );

  ipcMain.handle("gordian:taskspace:select", (_event, spaceId: string | null) =>
    engine.selectTaskSpace(spaceId)
  );
  ipcMain.handle("gordian:taskspace:create", (_event, name?: string) =>
    engine.createOrGetTaskSpace({
      ...(name !== undefined ? { name } : {}),
      activate: true,
      initialUrl: "gordian://newtab"
    })
  );
  ipcMain.handle("gordian:taskspace:close", (_event, spaceId: string) =>
    engine.closeTaskSpace(spaceId)
  );
  ipcMain.handle(
    "gordian:taskspace:ownership",
    (_event, spaceId: string, ownership: TaskOwnership) =>
      engine.setTaskOwnership(spaceId, ownership)
  );
}

if (gotSingleInstanceLock) {
  app.whenReady().then(() => {
    applyLocalNetworkRuntimePolicy();
    void bootstrap().catch((err) => {
      console.error("Failed to bootstrap Gordian Electron:", err);
      app.exit(1);
    });
  });
}
