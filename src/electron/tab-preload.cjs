"use strict";

// Runs in every tab. Websites get nothing; only Gordian's own internal pages (gordian://) receive
// the settings bridge. The main process re-checks the sender origin on every call.
const { contextBridge, ipcRenderer } = require("electron");

const INTERNAL_PROTOCOL = "gordian:";
const CHANGED_CHANNEL = "gordian-settings:changed";
// Must match PAGE_PRINT_CHANNEL in approval-frames.ts and PRINT_MESSAGE_KEY in approval-page-hooks.ts.
const PRINT_CHANNEL = "gordian-page:print";
const PRINT_MESSAGE_KEY = "__printRequest";

if (window.location.protocol === INTERNAL_PROTOCOL) {
  const call = (name, ...args) => ipcRenderer.invoke(`gordian-settings:${name}`, ...args);

  contextBridge.exposeInMainWorld("gordianSettings", {
    getState: () => call("get-state"),
    navigate: (input) => call("navigate", input),

    createProfile: (name) => call("profile-create", name),
    switchProfile: (profileId) => call("profile-switch", profileId),
    deleteProfile: (profileId) => call("profile-delete", profileId),

    chromeBookmarks: (query, offset) => call("chrome-bookmarks", query, offset),
    chromeHistory: (query, offset) => call("chrome-history", query, offset),
    listImportSources: () => call("import-sources"),
    openAccessGuide: () => call("access-guide-open"),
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
} else if (window.top === window) {
  // print() in this page or any of its frames posts a request here (see approval-page-hooks.ts).
  // This listener is registered before any page script, so stopping the event hides it from pages.
  window.addEventListener(
    "message",
    (event) => {
      const data = event.data;
      const request = event.isTrusted && data && typeof data === "object" ? data[PRINT_MESSAGE_KEY] : undefined;
      if (!request || typeof request !== "object") {
        return;
      }
      event.stopImmediatePropagation();
      ipcRenderer.send(PRINT_CHANNEL, {
        title: typeof request.title === "string" ? request.title : "",
        url: typeof request.url === "string" ? request.url : "",
        origin: event.origin
      });
    },
    true
  );
}
