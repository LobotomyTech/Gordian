"use strict";

// Bridge for the Full Disk Access guide panel only. The main process checks the sender on every call.
const { contextBridge, ipcRenderer } = require("electron");

const PREFIX = "gordian-access-guide:";
const invoke = (name, ...args) => ipcRenderer.invoke(`${PREFIX}${name}`, ...args);

contextBridge.exposeInMainWorld("gordianAccessGuide", {
  info: () => invoke("info"),
  openSettings: () => invoke("open-settings"),
  check: () => invoke("check"),
  notNow: () => invoke("not-now"),
  close: () => invoke("close"),
  resize: (height) => invoke("resize", height),
  // A native drag has to start while the mouse is down, so this is a fire-and-forget message.
  startDrag: () => ipcRenderer.send(`${PREFIX}start-drag`),
  onAccessChanged: (listener) => {
    ipcRenderer.on(`${PREFIX}access-changed`, (_event, access) => listener(access));
  }
});
