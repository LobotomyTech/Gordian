"use strict";

const api = window.gordianSettings;
const ROUTES = ["profiles", "import", "bookmarks", "history", "automation", "approvals"];
const DEFAULT_ROUTE = "profiles";
const REFRESH_INTERVAL_MS = 3000;
const NEW_PROFILE_VALUE = "__new__";
const BROWSER_NAMES = { chrome: "Chrome", "chrome-beta": "Chrome Beta", chromium: "Chromium", edge: "Microsoft Edge", brave: "Brave" };
const POLICY_LABELS = [
  ["download", "Downloads"],
  ["permission", "Site permissions"],
  ["dialog", "Page dialogs"],
  ["file-chooser", "File pickers"],
  ["basic-auth", "Sign-in prompts"],
  ["certificate", "Certificate warnings"],
  ["beforeunload", "Leave-page warnings"],
  ["external-protocol", "Open external apps"],
  ["print", "Printing"],
  ["device", "Connect to devices"],
  ["client-certificate", "Security certificates"]
];
const POLICY_ACTIONS = [["ask", "Ask"], ["allow", "Allow"], ["deny", "Block"]];
const RESOLVED_BY = { human: "by you", agent: "by an agent", policy: "by your settings", timeout: "after no response" };
const DOWNLOAD_STATES = { "pending-approval": "Waiting for approval", progressing: "Downloading", completed: "Done", cancelled: "Cancelled", interrupted: "Failed" };

let state = null;
let sources = [];
let pendingDeleteId = null;

const $ = (selector) => document.querySelector(selector);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "onclick") node.addEventListener("click", value);
    else node.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child !== null && child !== undefined && child !== false) node.append(child);
  }
  return node;
}

function checkIcon() {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "icon current");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "Current profile");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", "m5 12.5 4.5 4.5L19 7.5");
  svg.append(path);
  return svg;
}

function button(label, variant, onclick) {
  return el("button", { type: "button", class: `btn ${variant}`, onclick }, label);
}

function formatBytes(bytes) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

function hostOf(origin) {
  try {
    return new URL(origin).hostname;
  } catch {
    return origin;
  }
}

/* ---------------- Routing ---------------- */

function currentRoute() {
  const fromHash = location.hash.replace(/^#\/?/, "");
  const fromPath = location.pathname.replace(/^\/+/, "").split("/")[0];
  return [fromHash, fromPath].find((r) => ROUTES.includes(r)) ?? DEFAULT_ROUTE;
}

function showRoute() {
  const route = currentRoute();
  for (const link of document.querySelectorAll(".nav-item")) {
    link.classList.toggle("selected", link.dataset.route === route);
    if (link.dataset.route === route) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  for (const section of document.querySelectorAll("[data-section]")) {
    section.hidden = section.dataset.section !== route;
  }
  if (route === "import") void loadSources();
  if (route === "history") void loadHistory();
  if (route === "bookmarks") void loadBookmarks();
}

document.querySelector("nav").addEventListener("click", (event) => {
  const link = event.target.closest("a[data-route]");
  if (!link) return;
  event.preventDefault();
  history.pushState(null, "", `/${link.dataset.route}`);
  showRoute();
});
window.addEventListener("popstate", showRoute);
window.addEventListener("hashchange", showRoute);

/* ---------------- Profiles ---------------- */

function profileRow(profile) {
  const avatar = el("span", { class: "avatar", "aria-hidden": "true" }, profile.name.charAt(0).toUpperCase());
  avatar.style.background = profile.color;
  const names = profile.extensions.map((e) => e.name);
  const detail = names.length ? el("div", { class: "secondary" }, `Extensions: ${names.join(", ")}`) : null;
  const text = el("div", { class: "item-text" }, el("div", {}, profile.name), detail);

  if (pendingDeleteId === profile.id) {
    text.replaceChildren(el("div", {}, `Delete “${profile.name}”?`), el("div", { class: "secondary" }, "Tabs open in this profile will close."));
    return el("li", { class: "item" }, avatar, text, el("div", { class: "item-actions" },
      button("Cancel", "outline", () => { pendingDeleteId = null; renderProfiles(); }),
      button("Delete", "danger", () => runProfileAction(() => api.deleteProfile(profile.id), "Couldn't delete this profile."))));
  }

  const actions = el("div", { class: "item-actions" });
  if (profile.isActive) {
    actions.append(checkIcon());
  } else {
    actions.append(button("Switch", "text", () => runProfileAction(() => api.switchProfile(profile.id), "Couldn't switch profiles.")));
  }
  if (profile.canDelete) {
    actions.append(button("Delete", "text", () => { pendingDeleteId = profile.id; renderProfiles(); }));
  }
  return el("li", { class: "item" }, avatar, text, actions);
}

function renderProfiles() {
  $("#profile-list").replaceChildren(...state.profiles.map(profileRow));
}

async function runProfileAction(action, failureMessage) {
  $("#profile-message").textContent = "";
  try {
    await action();
    pendingDeleteId = null;
  } catch (err) {
    console.error(failureMessage, err);
    $("#profile-message").textContent = failureMessage;
  }
  await refresh();
}

$("#add-profile-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = $("#new-profile-name");
  const name = input.value.trim();
  if (!name) return;
  void runProfileAction(async () => {
    await api.createProfile(name);
    input.value = "";
  }, "Couldn't add this profile.");
});

/* ---------------- Import ---------------- */

function sourceLabel(source) {
  const identity = [source.displayName, source.email].filter(Boolean).join(" · ");
  const ambiguous = sources.some((other) => other.dir !== source.dir &&
    other.displayName === source.displayName && other.email === source.email);
  return ambiguous ? `${identity} — ${BROWSER_NAMES[source.browser]} / ${source.directoryName}` : identity;
}

function renderSourcePreview() {
  const source = sources.find((s) => s.dir === $("#source-profile").value);
  $("#source-preview").hidden = !source;
  if (!source) return;
  const details = [BROWSER_NAMES[source.browser], source.directoryName];
  $("#source-profile").title = sourceLabel(source);
  if (source.lastUsed) details.push("Last used");
  if (source.bookmarkError === "denied") details.push("Allow Full Disk Access to read bookmarks.");
  else if (source.bookmarkError === "encrypted") details.push("Encrypted bookmarks can't be imported yet.");
  else if (source.bookmarkError) details.push("Couldn't read bookmarks.");
  $("#source-details").textContent = details.join(" · ");
  $("#source-counts").textContent = [
    [source.visits, "visit"], [source.bookmarks, "bookmark"], [source.extensions, "extension"]
  ].filter(([count]) => count !== undefined)
    .map(([count, noun]) => `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`).join("  ·  ");
}

let importing = false;
let importAccessDenied = false;
let accessGuideOffered = false;

async function openAccessGuide() {
  try {
    await api.openAccessGuide();
  } catch (err) {
    console.error("Failed to open the Full Disk Access guide", err);
  }
}

async function loadSources() {
  let accessDenied = false;
  try {
    ({ sources, accessDenied } = await api.listImportSources());
  } catch (err) {
    console.error("Failed to list Chrome profiles", err);
    sources = [];
  }
  const result = $("#import-result");
  result.hidden = !accessDenied;
  importAccessDenied = accessDenied;
  if (accessDenied) {
    result.replaceChildren(
      el("div", {}, "To import, Gordian needs Full Disk Access to read your Chrome data."),
      el("button", { class: "btn tonal", type: "button", onclick: () => void openAccessGuide() }, "Allow Access…")
    );
    // Shown once per visit; the button reopens it.
    if (!accessGuideOffered) {
      accessGuideOffered = true;
      void openAccessGuide();
    }
  }
  const select = $("#source-profile");
  const previous = select.value;
  select.replaceChildren(...(sources.length
    ? sources.map((s) => el("option", { value: s.dir }, sourceLabel(s)))
    : [el("option", { value: "" }, accessDenied ? "Chrome data not available" : "No Chrome profiles found")]));
  select.disabled = sources.length === 0;
  if (sources.some((s) => s.dir === previous)) select.value = previous;
  if (previous && previous !== select.value) $("#new-target-name").value = "";
  renderSourcePreview();
  syncImportForm();
}

function renderTargetOptions() {
  const select = $("#target-profile");
  const previous = select.value || NEW_PROFILE_VALUE;
  select.replaceChildren(
    ...state.profiles.map((p) => el("option", { value: p.id }, p.name)),
    el("option", { value: NEW_PROFILE_VALUE }, "New Isolated Profile")
  );
  select.value = [...select.options].some((o) => o.value === previous) ? previous : NEW_PROFILE_VALUE;
  syncImportForm();
}

function syncImportForm() {
  const isNew = $("#target-profile").value === NEW_PROFILE_VALUE;
  $("#new-target-row").hidden = !isNew;
  const nameInput = $("#new-target-name");
  if (isNew && !nameInput.value) {
    nameInput.value = sources.find((s) => s.dir === $("#source-profile").value)?.displayName.slice(0, nameInput.maxLength) ?? "";
  }
  const anyItem = [...document.querySelectorAll('input[name="item"]')].some((c) => c.checked);
  $("#import-button").disabled = importing || !$("#source-profile").value || !anyItem || (isNew && !nameInput.value.trim());
}

function describeReport(report) {
  const lines = [];
  if (report.history) lines.push(`${report.history.imported.toLocaleString()} new history entries`);
  if (report.cookies) lines.push(`${report.cookies.imported.toLocaleString()} cookies from ${report.cookies.domains.toLocaleString()} sites`);
  if (report.extensions) lines.push(`${report.extensions.loaded.length} extensions`);
  if (report.passwords) lines.push(`${report.passwords.imported.toLocaleString()} saved passwords`);
  if (report.bookmarks) lines.push(`${report.bookmarks.imported.toLocaleString()} bookmarks`);
  const skipped = (report.cookies?.skipped ?? 0) + (report.passwords?.skipped ?? 0) + (report.extensions?.skipped.length ?? 0);
  const profile = state?.profiles.find((p) => p.id === report.targetProfileId)?.name ?? "the profile";
  return el("div", {},
    el("div", {}, lines.length ? `Imported into ${profile}: ${lines.join(", ")}.` : `Nothing new was imported into ${profile}.`),
    skipped ? el("div", { class: "secondary" }, `${skipped.toLocaleString()} items were skipped.`) : null,
    report.warnings.length ? el("ul", { class: "secondary" }, report.warnings.map((w) => el("li", {}, w))) : null,
    state?.activeProfileId !== report.targetProfileId ? button(`Open ${profile}`, "tonal", () => void openImportedProfile(report)) : null);
}

async function openImportedProfile(report) {
  try {
    await api.switchProfile(report.targetProfileId);
  } catch {
    $("#import-result").append(el("div", {}, "Couldn't switch profiles. Open the imported profile from Profiles."));
  }
}

async function runImport() {
  const target = $("#target-profile").value;
  const request = {
    sourceDir: $("#source-profile").value,
    items: [...document.querySelectorAll('input[name="item"]:checked')].map((c) => c.value),
    ...(target === NEW_PROFILE_VALUE ? { newProfileName: $("#new-target-name").value.trim() } : { targetProfileId: target })
  };
  const switchAfter = $("#switch-on-import").checked;
  importing = true;
  const buttonEl = $("#import-button");
  const result = $("#import-result");
  buttonEl.disabled = true;
  buttonEl.textContent = "Importing…";
  result.hidden = false;
  result.replaceChildren("Importing from Chrome. This can take a minute.");
  try {
    const report = await api.importFromChrome(request);
    await refresh();
    result.replaceChildren(describeReport(report));
    if (switchAfter && report.targetProfileId !== state?.activeProfileId &&
        (!request.items.includes("cookies") || report.cookies?.imported > 0) &&
        (!request.items.includes("bookmarks") || report.bookmarks) &&
        (!request.items.includes("history") || report.history)) {
      await openImportedProfile(report);
    }
  } catch (err) {
    console.error("Import failed", err);
    result.replaceChildren("Import didn't finish. Close Chrome and try again.");
  } finally {
    importing = false;
    buttonEl.textContent = "Import Data";
    syncImportForm();
  }
}

$("#source-profile").addEventListener("change", () => { $("#new-target-name").value = ""; renderSourcePreview(); syncImportForm(); });
$("#target-profile").addEventListener("change", syncImportForm);
$("#new-target-name").addEventListener("input", syncImportForm);
for (const box of document.querySelectorAll('input[name="item"]')) box.addEventListener("change", syncImportForm);
$("#import-button").addEventListener("click", () => void runImport());

/* ---------------- Imported bookmarks and history ---------------- */

const SEARCH_DELAY_MS = 180;

function importedRow({ title, url, folder, visitedAt }) {
  const site = url && new URL(url).hostname;
  const detail = visitedAt ? new Date(visitedAt).toLocaleString() : folder;
  return el("li", { class: "item" },
    el("div", { class: "item-text" }, el("div", {}, title || site || "Bookmark"),
      el("div", { class: "secondary" }, [site || "Address unavailable", detail].filter(Boolean).join(" · "))),
    url && button("Open", "text", async function () {
      try {
        await api.navigate(url);
      } catch {
        this.closest("li").append(el("span", { class: "message" }, "Couldn't open this address."));
      }
    }));
}

function importedList(kind, id, read) {
  let request = 0;
  let timer;
  const query = $(`#${kind}-query`);
  const list = $(`#chrome-${id}`);
  const more = $(`#more-${id}`);
  async function load(append = false) {
    const current = ++request;
    more.hidden = true;
    if (!append) list.replaceChildren();
    try {
      const page = await read(query.value.trim(), list.childElementCount);
      if (current !== request) return;
      for (const row of page.items ?? page.visits) list.append(importedRow(row));
      if (!list.childElementCount) list.append(el("li", { class: "empty" },
        query.value.trim() ? `No matching ${id}.` : `No ${kind} imported in this profile.`));
      more.hidden = !page.hasMore;
    } catch {
      if (current === request) list.replaceChildren(el("li", { class: "empty" }, `Couldn't load ${kind}.`));
    }
  }
  query.addEventListener("input", () => {
    ++request;
    more.hidden = true;
    clearTimeout(timer);
    timer = setTimeout(() => void load(), SEARCH_DELAY_MS);
  });
  more.addEventListener("click", () => void load(true));
  return load;
}

const loadHistory = importedList("history", "visits", api.chromeHistory);
const loadBookmarks = importedList("bookmarks", "bookmarks", api.chromeBookmarks);

/* ---------------- Automation ---------------- */

function policySelect(scope, kind, label) {
  const audience = scope === "agent" ? "agent tasks" : "your browsing";
  const select = el("select", { "aria-label": `${label} for ${audience}` }, POLICY_ACTIONS.map(([value, label]) => el("option", { value }, label)));
  select.value = state.policy[scope][kind];
  select.addEventListener("change", () => {
    api.setPolicy(scope, kind, select.value).catch((err) => {
      console.error("Failed to save policy", err);
      select.value = state.policy[scope][kind];
    });
  });
  return select;
}

function renderAutomation() {
  $("#background-switch").setAttribute("aria-checked", String(state.background.runInBackground));
  if (document.activeElement?.closest("#policy-rows")) return;
  $("#policy-rows").replaceChildren(...POLICY_LABELS.map(([kind, label]) =>
    el("tr", {}, el("td", {}, label), el("td", {}, policySelect("agent", kind, label)), el("td", {}, policySelect("human", kind, label)))));
}

$("#background-switch").addEventListener("click", async () => {
  const next = !state.background.runInBackground;
  try {
    await api.setBackground({ runInBackground: next });
  } catch (err) {
    console.error("Failed to change background setting", err);
  }
  await refresh();
});

/* ---------------- Approvals ---------------- */

function pendingRow(item) {
  const who = item.fromAgent ? "Requested by an agent" : "Requested by a page you opened";
  const resolve = (decision) => api.resolveApproval(item.id, decision)
    .catch((err) => console.error("Failed to resolve request", err))
    .then(refresh);
  return el("li", { class: "item" },
    el("div", { class: "item-text" }, el("div", {}, item.title), el("div", { class: "secondary" }, `${who} · ${hostOf(item.origin)}`)),
    el("div", { class: "item-actions" }, button("Deny", "outline", () => resolve("deny")), button("Allow", "tonal", () => resolve("allow"))));
}

function renderApprovals() {
  for (const list of document.querySelectorAll("[data-pending-list]")) {
    list.replaceChildren(...(state.pending.length ? state.pending.map(pendingRow) : [el("li", { class: "empty" }, "Nothing is waiting for you.")]));
  }
  $("#import-pending").hidden = state.pending.length === 0;
  $("#nav-count").hidden = state.pending.length === 0;
  $("#nav-count").textContent = String(state.pending.length);
  $("#history-list").replaceChildren(...(state.history.length
    ? state.history.map((h) => el("li", { class: "item" }, el("div", { class: "item-text" }, el("div", {}, h.title),
        el("div", { class: "secondary" }, `${h.decision === "allow" ? "Allowed" : "Denied"} ${RESOLVED_BY[h.resolvedBy] ?? ""} · ${new Date(h.resolvedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`))))
    : [el("li", { class: "empty" }, "No recent requests.")]));
  $("#download-list").replaceChildren(...(state.downloads.length
    ? state.downloads.map((d) => el("li", { class: "item" }, el("div", { class: "item-text" }, el("div", {}, d.fileName),
        el("div", { class: "secondary" }, [DOWNLOAD_STATES[d.state] ?? d.state, d.totalBytes ? formatBytes(d.totalBytes) : null].filter(Boolean).join(" · ")))))
    : [el("li", { class: "empty" }, "No downloads yet.")]));
}

/* ---------------- Refresh loop ---------------- */

async function refresh() {
  try {
    state = await api.getState();
  } catch (err) {
    console.error("Failed to load settings", err);
    return;
  }
  renderProfiles();
  renderTargetOptions();
  renderAutomation();
  renderApprovals();
  // Picks up Full Disk Access as soon as it is turned on, without reopening the page.
  if (importAccessDenied && currentRoute() === "import") void loadSources();
}

api.onChange(() => void refresh());
setInterval(() => {
  if (document.visibilityState === "visible") void refresh();
}, REFRESH_INTERVAL_MS);
showRoute();
void refresh();
