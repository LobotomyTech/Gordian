// Popover content for the overlay view: profile menu, extensions menu and the approval bubble.
(() => {
  const api = window.gordian;
  if (!api) {
    return;
  }

  const DEFAULT_PROFILE_ID = "default";
  /** Gap between the toolbar button and the menu below it. */
  const MENU_OFFSET = 4;
  /** Keeps a menu off the window edge. */
  const EDGE_MARGIN = 8;
  /** Room under the bubble for its shadow inside the overlay view. */
  const BUBBLE_SHADOW_ROOM = 16;

  const panel = document.getElementById("panel");
  const backdrop = document.getElementById("backdrop");
  let request = null;
  let showSeq = 0;

  function report(action) {
    return (err) => console.error(`Gordian: ${action} failed:`, err);
  }

  function close() {
    void api.closeOverlay().catch(report("close popover"));
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function icon(symbolId, extraClass) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", extraClass ? `icon ${extraClass}` : "icon");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", symbolId);
    svg.appendChild(use);
    return svg;
  }

  function avatar(profile) {
    const node = el("span", "avatar", profile.name.slice(0, 1).toUpperCase());
    node.style.background = profile.color;
    return node;
  }

  function row(iconNode, label, onClick, role = "menuitem") {
    const button = el("button", "row");
    button.type = "button";
    button.setAttribute("role", role);
    button.append(iconNode, el("span", "label", label));
    button.addEventListener("click", onClick);
    return button;
  }

  function placeMenu(anchor) {
    panel.className = "panel menu";
    panel.style.left = "auto";
    panel.style.right = `${Math.max(EDGE_MARGIN, window.innerWidth - (anchor.x + anchor.width))}px`;
    panel.style.top = `${anchor.y + anchor.height + MENU_OFFSET}px`;
  }

  function renderProfileMenu(data, startCreating) {
    const active = data.profiles.find((p) => p.id === data.activeProfileId) || data.profiles[0];
    const header = el("div", "profile-header");
    const text = el("div");
    text.append(
      el("div", "name", active.name),
      el("div", "subtitle", active.id === DEFAULT_PROFILE_ID ? "Main profile" : "Isolated")
    );
    header.append(avatar(active), text);

    const list = el("div");
    list.setAttribute("role", "group");
    for (const profile of data.profiles) {
      const isActive = profile.id === data.activeProfileId;
      const item = row(avatar(profile), profile.name, () => {
        if (isActive) return close();
        void api.switchProfile(profile.id).catch(report("switch profile"));
      }, "menuitemradio");
      item.setAttribute("aria-checked", String(isActive));
      item.dataset.profileId = profile.id;
      if (isActive) {
        item.classList.add("selected");
        item.appendChild(icon("#i-check", "check"));
      }
      list.appendChild(item);
    }

    const importRow = row(icon("#i-import"), "Import from Chrome…", () => {
      close();
      void api.openSettings("import").catch(report("open import"));
    });
    importRow.id = "menu-import";
    const createSlot = el("div");
    const showCreateRow = () => {
      const createRow = row(icon("#i-plus"), "New Isolated Profile", () => showCreateForm());
      createRow.id = "menu-new-profile";
      createSlot.replaceChildren(createRow);
    };
    const showCreateForm = () => createSlot.replaceChildren(newProfileForm(showCreateRow));
    if (startCreating) showCreateForm();
    else showCreateRow();

    panel.replaceChildren(header, el("div", "divider"), list, el("div", "divider"), importRow, createSlot,
      backgroundRow(data.runInBackground));
    panel.querySelector("input, .row")?.focus();
  }

  function newProfileForm(onCancel) {
    const form = el("form", "new-profile-form");
    const input = el("input");
    input.placeholder = "Profile name";
    input.maxLength = 32;
    input.setAttribute("aria-label", "New profile name");
    form.append(icon("#i-plus"), input);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const name = input.value.trim();
      if (name) void api.createProfile(name).catch(report("create profile"));
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onCancel();
      }
    });
    setTimeout(() => input.focus(), 0);
    return form;
  }

  function backgroundRow(enabled) {
    const item = row(icon("#i-background"), "Run in Background", async () => {
      const next = item.getAttribute("aria-checked") !== "true";
      item.setAttribute("aria-checked", String(next));
      try {
        const settings = await api.setRunInBackground(next);
        item.setAttribute("aria-checked", String(settings.runInBackground));
      } catch (err) {
        item.setAttribute("aria-checked", String(!next));
        report("change background setting")(err);
      }
    }, "menuitemcheckbox");
    item.id = "menu-background";
    item.setAttribute("aria-checked", String(enabled));
    item.appendChild(el("span", "switch"));
    return item;
  }

  function renderExtensionsMenu(data) {
    const nodes = [el("div", "panel-title", "Extensions")];
    if (data.extensions.length === 0) {
      nodes.push(el("p", "empty", "No extensions in this profile"));
    }
    for (const ext of data.extensions) {
      let iconNode = icon("#i-puzzle");
      if (ext.icon) {
        iconNode = el("img", "ext-icon");
        iconNode.alt = "";
        iconNode.src = ext.icon;
      }
      nodes.push(row(iconNode, ext.name, () => close()));
    }
    nodes.push(el("div", "divider"), row(icon("#i-gear"), "Manage extensions", () => {
      close();
      void api.openSettings("profiles").catch(report("open extension settings"));
    }));
    panel.replaceChildren(...nodes);
    panel.querySelector(".row")?.focus();
  }

  function renderApprovalBubble(approval) {
    panel.className = "panel bubble";
    panel.removeAttribute("style");
    panel.setAttribute("role", "dialog");
    let host = approval.origin;
    try {
      host = new URL(approval.origin).host || approval.origin;
    } catch (err) {
      console.warn("Gordian: approval origin is not a URL, showing it as-is", err);
    }
    const closeBtn = el("button", "bubble-close");
    closeBtn.type = "button";
    closeBtn.title = "Close";
    closeBtn.setAttribute("aria-label", "Close");
    closeBtn.appendChild(icon("#i-close"));
    closeBtn.addEventListener("click", () => close());
    const head = el("div", "bubble-head");
    head.append(el("div", "bubble-origin", host), closeBtn);
    const body = el("div", "bubble-body");
    body.append(icon(approval.kind === "download" ? "#i-download" : "#i-shield"), el("span", "bubble-title", approval.title));
    const actions = el("div", "bubble-actions");
    for (const [label, decision, style] of [["Deny", "deny", "btn-outline"], ["Allow", "allow", "btn-tonal"]]) {
      const button = el("button", `btn ${style}`, label);
      button.type = "button";
      button.dataset.decision = decision;
      button.addEventListener("click", () => {
        void api.resolveApproval(approval.id, decision).catch(report(`${decision} request`));
      });
      actions.appendChild(button);
    }
    panel.replaceChildren(head, body, actions);
  }

  async function show(next) {
    const seq = ++showSeq;
    request = next;
    const data = await api.getOverlayData(next);
    if (seq !== showSeq) return;
    panel.removeAttribute("role");
    backdrop.hidden = next.kind === "approval";
    if (next.kind === "approval") {
      if (!data.approval) return close();
      renderApprovalBubble(data.approval);
    } else {
      placeMenu(next.anchor);
      panel.setAttribute("role", "menu");
      if (next.kind === "profile") renderProfileMenu(data, next.focusNewProfile === true);
      else renderExtensionsMenu(data);
    }
    panel.hidden = false;
    if (next.kind === "approval") {
      void api.resizeOverlay(panel.offsetTop + panel.offsetHeight + BUBBLE_SHADOW_ROOM).catch(report("size bubble"));
    }
  }

  api.onOverlayShow((next) => void show(next).catch(report("show popover")));
  api.onOverlayHide(() => {
    showSeq += 1;
    request = null;
    panel.hidden = true;
    backdrop.hidden = true;
    panel.replaceChildren();
  });
  backdrop.addEventListener("mousedown", () => close());
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && request) close();
  });
})();
