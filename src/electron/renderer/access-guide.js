"use strict";

const api = window.gordianAccessGuide;
const $ = (id) => document.getElementById(id);

const COPY = {
  denied: {
    title: "Allow Gordian to read your Chrome data",
    lead: "To import sign-ins, extensions and bookmarks, turn on Gordian in Full Disk Access.",
    status: "Waiting for permission…",
    primary: "Open Settings"
  },
  granted: {
    title: "Gordian can read your Chrome data",
    lead: "You can now import from Chrome in Settings.",
    status: "Access allowed",
    primary: "Done"
  }
};

let access = "denied";

function reportHeight() {
  const main = $("guide");
  void api.resize(main.getBoundingClientRect().height).catch((err) => console.error("Cannot resize the guide", err));
}

function render(next) {
  // "absent" (Chrome not installed) needs no setting either, so it reads as done.
  access = next === "denied" ? "denied" : "granted";
  const copy = COPY[access];
  $("guide").dataset.access = access;
  $("title").textContent = copy.title;
  $("lead").textContent = copy.lead;
  $("status-text").textContent = copy.status;
  $("primary").textContent = copy.primary;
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

$("not-now").addEventListener("click", () => void run(() => api.notNow(), "Not now"));

api.onAccessChanged((next) => render(next));

void run(async () => {
  const info = await api.info();
  if (info.iconDataUrl) $("app-icon").src = info.iconDataUrl;
  render(info.access);
}, "Load guide");
