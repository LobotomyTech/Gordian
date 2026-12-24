import { Menu, app, type MenuItemConstructorOptions } from "electron";
import type { GordianBrowserEngine } from "./browser-engine.js";
import {
  openHumanTab,
  openSettingsPage,
  reportActionError,
  sendShellCommand
} from "./shell-actions.js";

export interface MenuPoint {
  x: number;
  y: number;
}

export function installAppMenu(engine: GordianBrowserEngine): void {
  const isMac = process.platform === "darwin";
  const settingsItem: MenuItemConstructorOptions = {
    label: "Settings…",
    accelerator: "CmdOrCtrl+,",
    click: () => void openSettingsPage(engine).catch(reportActionError("open settings"))
  };

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" as const },
              { type: "separator" as const },
              settingsItem,
              { type: "separator" as const },
              { role: "hide" as const },
              { role: "hideOthers" as const },
              { role: "unhide" as const },
              { type: "separator" as const },
              { role: "quit" as const }
            ]
          }
        ]
      : []),
    {
      label: "File",
      submenu: [
        {
          label: "New Tab",
          accelerator: "CmdOrCtrl+T",
          click: () => void openHumanTab(engine).catch(reportActionError("open new tab"))
        },
        {
          label: "Close Tab",
          accelerator: "CmdOrCtrl+W",
          click: () => {
            const activeId = engine.getActiveTabId();
            if (activeId) {
              void engine.closeTab(activeId).catch(reportActionError("close tab"));
            }
          }
        },
        { type: "separator" },
        {
          label: "Focus Address Bar",
          accelerator: "CmdOrCtrl+L",
          click: () => engine.focusAddressBar()
        },
        ...(isMac ? [] : [{ type: "separator" as const }, settingsItem])
      ]
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" }
      ]
    },
    {
      label: "View",
      submenu: [
        {
          label: "Reload",
          accelerator: "CmdOrCtrl+R",
          click: () => {
            const id = engine.getActiveTabId();
            if (id) engine.reloadTab(id);
          }
        },
        {
          label: "Back",
          accelerator: "CmdOrCtrl+[",
          click: () => {
            const id = engine.getActiveTabId();
            if (id) engine.goBack(id);
          }
        },
        {
          label: "Forward",
          accelerator: "CmdOrCtrl+]",
          click: () => {
            const id = engine.getActiveTabId();
            if (id) engine.goForward(id);
          }
        },
        { type: "separator" },
        {
          label: "Imported History",
          accelerator: "CmdOrCtrl+Y",
          click: () => void openSettingsPage(engine, "history").catch(reportActionError("open history"))
        },
        {
          label: "Previous Tab",
          accelerator: "CmdOrCtrl+Shift+[",
          click: () => engine.cycleActiveTab(-1)
        },
        {
          label: "Next Tab",
          accelerator: "CmdOrCtrl+Shift+]",
          click: () => engine.cycleActiveTab(1)
        },
        { type: "separator" },
        {
          label: "Developer Tools",
          accelerator: "Alt+CmdOrCtrl+I",
          click: () => engine.openActiveDevTools()
        }
      ]
    },
    {
      label: "Window",
      submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "front" }]
    }
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** Chrome's "⋮" menu, anchored under the toolbar button. */
export function popupToolbarMenu(engine: GordianBrowserEngine, point: MenuPoint): void {
  const window = engine.getWindow();
  if (!window || window.isDestroyed()) {
    return;
  }
  const template: MenuItemConstructorOptions[] = [
    {
      label: "New Tab",
      accelerator: "CmdOrCtrl+T",
      click: () => void openHumanTab(engine).catch(reportActionError("open new tab"))
    },
    { label: "New Isolated Profile…", click: () => sendShellCommand(engine, "new-profile") },
    { type: "separator" },
    {
      label: "Import from Chrome…",
      click: () => void openSettingsPage(engine, "import").catch(reportActionError("open import"))
    },
    {
      label: "Settings",
      accelerator: "CmdOrCtrl+,",
      click: () => void openSettingsPage(engine).catch(reportActionError("open settings"))
    },
    { type: "separator" },
    {
      label: "Developer Tools",
      accelerator: "Alt+CmdOrCtrl+I",
      click: () => engine.openActiveDevTools()
    }
  ];
  Menu.buildFromTemplate(template).popup({ window, x: Math.round(point.x), y: Math.round(point.y) });
}

/** Right-click menu of an agent tab group chip. */
export function popupGroupMenu(engine: GordianBrowserEngine, spaceId: string, point: MenuPoint): void {
  const window = engine.getWindow();
  const space = engine.findTaskSpace(spaceId);
  if (!window || window.isDestroyed() || !space) {
    return;
  }
  const ownershipItem: MenuItemConstructorOptions =
    space.ownership === "agent"
      ? { label: "Take Over", click: () => engine.setTaskOwnership(space.spaceId, "human") }
      : { label: "Hand Back to Agent", click: () => engine.setTaskOwnership(space.spaceId, "agent") };
  const template: MenuItemConstructorOptions[] = [
    ownershipItem,
    { type: "separator" },
    {
      label: "Close Group",
      click: () => void engine.closeTaskSpace(space.spaceId).catch(reportActionError("close group"))
    }
  ];
  Menu.buildFromTemplate(template).popup({ window, x: Math.round(point.x), y: Math.round(point.y) });
}
