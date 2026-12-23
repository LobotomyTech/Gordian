// Tab strip: the person's tabs, then each agent task as a Chrome-style tab group (chip + coloured line).
(() => {
  const GROUP_COLOR_COUNT = 8;
  /** Below this width a tab shows only its icon, like Chrome's compressed tabs. */
  const NARROW_TAB_WIDTH = 72;
  const MIDDLE_BUTTON = 1;
  const AGENT_TOOLTIP = "Agent is using these tabs";
  const HUMAN_TOOLTIP = "You're using these tabs";

  const collapsedGroups = new Set();
  const nodes = new Map();

  function svgIcon(symbolId) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "icon");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", symbolId);
    svg.appendChild(use);
    return svg;
  }

  /** Stable colour per group, so a task keeps its colour across restarts of the shell. */
  function groupColorIndex(spaceId) {
    let hash = 0;
    for (const ch of spaceId) {
      hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    }
    return hash % GROUP_COLOR_COUNT;
  }

  function applyGroupColor(el, spaceId) {
    const idx = groupColorIndex(spaceId);
    el.style.setProperty("--chip", `var(--group-${idx})`);
    el.style.setProperty("--chip-text", `var(--group-${idx}-text)`);
  }

  function tabIconKey(tab) {
    if (tab.isLoading) return "loading";
    return tab.favicon ? `img:${tab.favicon}` : "globe";
  }

  function paintTabIcon(iconEl, tab) {
    const key = tabIconKey(tab);
    if (iconEl.dataset.key === key) return;
    iconEl.dataset.key = key;
    iconEl.replaceChildren();
    if (key === "loading") {
      const spinner = document.createElement("span");
      spinner.className = "spinner";
      iconEl.appendChild(spinner);
    } else if (key === "globe") {
      iconEl.appendChild(svgIcon("#i-globe"));
    } else {
      const img = document.createElement("img");
      img.alt = "";
      img.src = tab.favicon;
      img.addEventListener("error", () => {
        iconEl.dataset.key = "globe";
        iconEl.replaceChildren(svgIcon("#i-globe"));
      });
      iconEl.appendChild(img);
    }
  }

  function createTabNode(tabId, api) {
    const el = document.createElement("div");
    el.className = "tab";
    el.setAttribute("role", "tab");
    el.dataset.tabId = tabId;
    const bg = document.createElement("div");
    bg.className = "tab-bg";
    const icon = document.createElement("span");
    icon.className = "tab-icon";
    const title = document.createElement("span");
    title.className = "tab-title";
    const close = document.createElement("button");
    close.type = "button";
    close.className = "tab-close";
    close.title = "Close tab";
    close.setAttribute("aria-label", "Close tab");
    close.appendChild(svgIcon("#i-close"));
    const line = document.createElement("div");
    line.className = "group-line";
    el.append(bg, icon, title, close, line);

    el.addEventListener("click", () => void api.activateTab(tabId));
    el.addEventListener("auxclick", (event) => {
      if (event.button === MIDDLE_BUTTON) void api.closeTab(tabId);
    });
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      void api.closeTab(tabId);
    });
    return el;
  }

  function updateTabNode(el, tab, state, { first, spaceId }) {
    const label = tab.title || tab.url || "New Tab";
    el.querySelector(".tab-title").textContent = label;
    el.title = label;
    el.classList.toggle("active", tab.tabId === state.activeTabId);
    el.classList.toggle("first", first);
    el.setAttribute("aria-selected", String(tab.tabId === state.activeTabId));
    el.querySelector(".group-line").hidden = !spaceId;
    if (spaceId) applyGroupColor(el, spaceId);
    paintTabIcon(el.querySelector(".tab-icon"), tab);
  }

  function createChipNode(spaceId, api) {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "group-chip";
    el.dataset.spaceId = spaceId;
    const agentIcon = svgIcon("#i-agent");
    agentIcon.classList.add("agent-indicator");
    const name = document.createElement("span");
    name.className = "chip-name";
    const line = document.createElement("div");
    line.className = "group-line";
    el.append(agentIcon, name, line);
    applyGroupColor(el, spaceId);
    el.addEventListener("click", () => toggleGroup(spaceId, api));
    el.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      void api.showGroupMenu(spaceId, { x: event.clientX, y: event.clientY });
    });
    return el;
  }

  function updateChipNode(el, space) {
    const agentOwned = space.ownership === "agent";
    const collapsed = collapsedGroups.has(space.spaceId);
    el.querySelector(".chip-name").textContent = space.name;
    el.querySelector(".agent-indicator").style.display = agentOwned ? "" : "none";
    el.title = agentOwned ? AGENT_TOOLTIP : HUMAN_TOOLTIP;
    el.setAttribute("aria-label", `${space.name}, ${el.title}`);
    el.setAttribute("aria-expanded", String(!collapsed));
    el.classList.toggle("collapsed", collapsed);
  }

  let lastState = null;
  let lastApi = null;

  function toggleGroup(spaceId, api) {
    if (collapsedGroups.has(spaceId)) {
      collapsedGroups.delete(spaceId);
    } else {
      collapsedGroups.add(spaceId);
      // Collapsing hides the tab being viewed, so move to the person's own tabs as Chrome does.
      const active = lastState && lastState.allTabs.find((t) => t.tabId === lastState.activeTabId);
      if (active && active.spaceId === spaceId) void api.selectTaskSpace(null);
    }
    if (lastState) render(document.getElementById("tabs"), lastState, api);
  }

  function nodeFor(key, create) {
    let el = nodes.get(key);
    if (!el) {
      el = create();
      nodes.set(key, el);
    }
    return el;
  }

  function render(container, state, api) {
    lastState = state;
    lastApi = api;
    const desired = [];
    const humanTabs = state.allTabs.filter(
      (t) => t.spaceId === null && t.profileId === state.activeProfileId
    );
    humanTabs.forEach((tab, idx) => {
      const el = nodeFor(`tab:${tab.tabId}`, () => createTabNode(tab.tabId, api));
      updateTabNode(el, tab, state, { first: idx === 0, spaceId: null });
      desired.push(el);
    });
    for (const space of state.taskSpaces) {
      const chip = nodeFor(`group:${space.spaceId}`, () => createChipNode(space.spaceId, api));
      updateChipNode(chip, space);
      desired.push(chip);
      if (collapsedGroups.has(space.spaceId)) continue;
      for (const tab of state.allTabs.filter((t) => t.spaceId === space.spaceId)) {
        const el = nodeFor(`tab:${tab.tabId}`, () => createTabNode(tab.tabId, api));
        updateTabNode(el, tab, state, { first: false, spaceId: space.spaceId });
        desired.push(el);
      }
    }
    pruneNodes(new Set(desired));
    const current = [...container.children];
    // Only re-order when needed: moving nodes resets hover state under the pointer.
    if (current.length !== desired.length || current.some((el, i) => el !== desired[i])) {
      container.replaceChildren(...desired);
    }
    updateNarrowTabs(container);
  }

  function pruneNodes(keep) {
    for (const [key, el] of nodes) {
      const spaceId = key.startsWith("group:") ? key.slice("group:".length) : null;
      const groupGone = spaceId && !lastState.taskSpaces.some((s) => s.spaceId === spaceId);
      const tabGone = !spaceId && !lastState.allTabs.some((t) => `tab:${t.tabId}` === key);
      if (groupGone || tabGone) {
        nodes.delete(key);
        if (spaceId) collapsedGroups.delete(spaceId);
      }
      if (!keep.has(el)) el.remove();
    }
  }

  function updateNarrowTabs(container) {
    for (const el of container.querySelectorAll(".tab")) {
      el.classList.toggle("narrow", el.getBoundingClientRect().width < NARROW_TAB_WIDTH);
    }
  }

  window.addEventListener("resize", () => {
    if (lastState && lastApi) updateNarrowTabs(document.getElementById("tabs"));
  });

  window.GordianTabStrip = { render };
})();
