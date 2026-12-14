import { Menu, app, type MenuItemConstructorOptions } from "electron";
import type { GordianBrowserEngine } from "./browser-engine.js";

export function installAppMenu(engine: GordianBrowserEngine): void {
  const isMac = process.platform === "darwin";

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" as const },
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
          click: () => {
            const state = engine.getStateSnapshot();
            void engine.createTab({
              profileId: state.activeProfileId,
              spaceId: state.activeSpaceId,
              activate: true
            });
          }
        },
        {
          label: "Close Tab",
          accelerator: "CmdOrCtrl+W",
          click: () => {
            const activeId = engine.getActiveTabId();
            if (activeId) {
              void engine.closeTab(activeId);
            }
          }
        },
        { type: "separator" },
        {
          label: "Focus Address Bar",
          accelerator: "CmdOrCtrl+L",
          click: () => engine.focusAddressBar()
        }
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
          label: "Toggle Sidebar",
          accelerator: "CmdOrCtrl+\\",
          click: () => engine.toggleSidebar()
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
          label: "Toggle Page DevTools",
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
