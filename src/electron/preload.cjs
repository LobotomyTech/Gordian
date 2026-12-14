"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("gordian", {
  getState: () => ipcRenderer.invoke("gordian:get-state"),
  toggleSidebar: () => ipcRenderer.invoke("gordian:toggle-sidebar"),

  createTab: (url) => ipcRenderer.invoke("gordian:tab:create", url),
  activateTab: (tabId) => ipcRenderer.invoke("gordian:tab:activate", tabId),
  closeTab: (tabId) => ipcRenderer.invoke("gordian:tab:close", tabId),
  navigateTab: (tabId, url) => ipcRenderer.invoke("gordian:tab:navigate", tabId, url),
  goBack: (tabId) => ipcRenderer.invoke("gordian:tab:back", tabId),
  goForward: (tabId) => ipcRenderer.invoke("gordian:tab:forward", tabId),
  reloadTab: (tabId) => ipcRenderer.invoke("gordian:tab:reload", tabId),

  createProfile: (name) => ipcRenderer.invoke("gordian:profile:create", name),
  switchProfile: (profileId) => ipcRenderer.invoke("gordian:profile:switch", profileId),
  deleteProfile: (profileId) => ipcRenderer.invoke("gordian:profile:delete", profileId),

  selectTaskSpace: (spaceId) => ipcRenderer.invoke("gordian:taskspace:select", spaceId),
  createTaskSpace: (name) => ipcRenderer.invoke("gordian:taskspace:create", name),
  closeTaskSpace: (spaceId) => ipcRenderer.invoke("gordian:taskspace:close", spaceId),
  setTaskOwnership: (spaceId, ownership) =>
    ipcRenderer.invoke("gordian:taskspace:ownership", spaceId, ownership),

  onState: (listener) => {
    const handler = (_event, snapshot) => listener(snapshot);
    ipcRenderer.on("gordian:state", handler);
    return () => ipcRenderer.removeListener("gordian:state", handler);
  },

  onFocusAddressBar: (listener) => {
    const handler = () => listener();
    ipcRenderer.on("gordian:focus-address-bar", handler);
    return () => ipcRenderer.removeListener("gordian:focus-address-bar", handler);
  }
});
