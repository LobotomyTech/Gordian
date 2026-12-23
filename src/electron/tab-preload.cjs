"use strict";

// Runs in every tab. Websites get nothing; only Gordian's own internal pages (gordian://) receive
// the settings bridge. The main process re-checks the sender origin on every call.
const { contextBridge, ipcRenderer } = require("electron");

const INTERNAL_PROTOCOL = "gordian:";
const CHANGED_CHANNEL = "gordian-settings:changed";

if (window.location.protocol === INTERNAL_PROTOCOL) {
  const call = (name, ...args) => ipcRenderer.invoke(`gordian-settings:${name}`, ...args);

  contextBridge.exposeInMainWorld("gordianSettings", {
    getState: () => call("get-state"),
    navigate: (input) => call("navigate", input),

    createProfile: (name) => call("profile-create", name),
    switchProfile: (profileId) => call("profile-switch", profileId),
    deleteProfile: (profileId) => call("profile-delete", profileId),

    listImportSources: () => call("import-sources"),
    importFromChrome: (request) => call("import-run", request),

    setBackground: (patch) => call("background-set", patch),
    setPolicy: (scope, kind, action) => call("policy-set", scope, kind, action),
    resolveApproval: (id, decision) => call("approval-resolve", id, decision),

    onChange: (listener) => {
      const handler = () => listener();
      ipcRenderer.on(CHANGED_CHANNEL, handler);
      return () => ipcRenderer.removeListener(CHANGED_CHANNEL, handler);
    }
  });
}
