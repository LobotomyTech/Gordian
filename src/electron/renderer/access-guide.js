"use strict";

const api = window.gordianAccessGuide;
const $ = (id) => document.getElementById(id);

const COPY = {
  denied: {
    title: "Allow Gordian to read your Chrome data",
    lead: "To import sign-ins, extensions and bookmarks from Chrome, turn on Gordian in Full Disk Access.",
    primary: "Open System Settings"
  },
  granted: {
    title: "Gordian can read your Chrome data",
    lead: "You can now import from Chrome in Settings.",
    primary: "Done"
  }
};
const STILL_DENIED =
  "Gordian still can't read your Chrome data. If Gordian is already on in the list, quit Gordian and open it again.";

let access = "denied";

function reportHeight() {
  const main = $("guide");
  void api.resize(main.getBoundingClientRect().height).catch((err) => console.error("Cannot resize the guide", err));
}

function render(next, { showStatus = false } = {}) {
  // "absent" (Chrome not installed) needs no setting either, so it reads as done.
  access = next === "denied" ? "denied" : "granted";
  const copy = COPY[access];
  $("guide").dataset.access = access;
  $("title").textContent = copy.title;
  $("lead").textContent = copy.lead;
  $("primary").textContent = copy.primary;
  const status = $("status");
  status.hidden = !(showStatus && access === "denied");
  status.textContent = status.hidden ? "" : STILL_DENIED;
  reportHeight();
}

async function run(action, label) {
  try {
    return await action();
  } catch (err) {
    console.error(`${label} failed`, err);
    return undefined;
  }
}

$("drag-source").addEventListener("dragstart", (event) => {
  event.preventDefault();
  api.startDrag();
});

$("primary").addEventListener("click", () => {
  void run(() => (access === "granted" ? api.close() : api.openSettings()), "Primary action");
});

$("check").addEventListener("click", async () => {
  const next = await run(() => api.check(), "Check");
  if (next) render(next, { showStatus: true });
});

$("not-now").addEventListener("click", () => void run(() => api.notNow(), "Not now"));

api.onAccessChanged((next) => render(next));

void run(async () => {
  const info = await api.info();
  if (info.iconDataUrl) $("app-icon").src = info.iconDataUrl;
  render(info.access);
}, "Load guide");
