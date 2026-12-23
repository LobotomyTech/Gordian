"use strict";

// Shared by the browser frame (renderer/index.html) and its popover overlay (renderer/overlay.html).
const { contextBridge, ipcRenderer } = require("electron");

const subscribe = (channel) => (listener) => {
  const handler = (_event, payload) => listener(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld("gordian", {
  getState: () => ipcRenderer.invoke("gordian:get-state"),

  createTab: (url) => ipcRenderer.invoke("gordian:tab:create", url),
  activateTab: (tabId) => ipcRenderer.invoke("gordian:tab:activate", tabId),
  closeTab: (tabId) => ipcRenderer.invoke("gordian:tab:close", tabId),
  navigateTab: (tabId, url) => ipcRenderer.invoke("gordian:tab:navigate", tabId, url),
  goBack: (tabId) => ipcRenderer.invoke("gordian:tab:back", tabId),
  goForward: (tabId) => ipcRenderer.invoke("gordian:tab:forward", tabId),
  reloadTab: (tabId) => ipcRenderer.invoke("gordian:tab:reload", tabId),

  createProfile: (name) => ipcRenderer.invoke("gordian:profile:create", name),
  switchProfile: (profileId) => ipcRenderer.invoke("gordian:profile:switch", profileId),
  setRunInBackground: (enabled) => ipcRenderer.invoke("gordian:background:set", enabled),

  selectTaskSpace: (spaceId) => ipcRenderer.invoke("gordian:taskspace:select", spaceId),
  closeTaskSpace: (spaceId) => ipcRenderer.invoke("gordian:taskspace:close", spaceId),
  setTaskOwnership: (spaceId, ownership) =>
    ipcRenderer.invoke("gordian:taskspace:ownership", spaceId, ownership),
  resolveApproval: (id, decision, answer) =>
    ipcRenderer.invoke("gordian:approval:resolve", id, decision, answer),

  showToolbarMenu: (point) => ipcRenderer.invoke("gordian:shell:toolbar-menu", point),
  showGroupMenu: (spaceId, point) => ipcRenderer.invoke("gordian:shell:group-menu", spaceId, point),
  openSettings: (section) => ipcRenderer.invoke("gordian:shell:open-settings", section),

  openOverlay: (request) => ipcRenderer.invoke("gordian:overlay:open", request),
  closeOverlay: (kind) => ipcRenderer.invoke("gordian:overlay:close", kind),
  resizeOverlay: (height) => ipcRenderer.invoke("gordian:overlay:resize", height),
  getOverlayData: (request) => ipcRenderer.invoke("gordian:overlay:data", request),

  onState: subscribe("gordian:state"),
  onFocusAddressBar: subscribe("gordian:focus-address-bar"),
  onShellCommand: subscribe("gordian:shell:command"),
  onOverlayChanged: subscribe("gordian:overlay:changed"),
  onOverlayShow: subscribe("gordian:overlay:show"),
  onOverlayHide: subscribe("gordian:overlay:hide")
});
