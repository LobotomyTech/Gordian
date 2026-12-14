(() => {
  const api = window.gordian;
  if (!api) {
    return;
  }

  let currentState = null;
  let isEditingAddress = false;

  const tabStripEl = document.getElementById("tab-strip");
  const btnSidebar = document.getElementById("btn-sidebar");
  const btnNewTab = document.getElementById("btn-new-tab");
  const btnBack = document.getElementById("btn-back");
  const btnForward = document.getElementById("btn-forward");
  const btnReload = document.getElementById("btn-reload");
  const addressForm = document.getElementById("address-form");
  const addressInput = document.getElementById("address-input");
  const securityIcon = document.getElementById("security-icon");
  const loadingBar = document.getElementById("loading-bar");
  const cdpLabel = document.getElementById("cdp-label");
  const taskspaceBanner = document.getElementById("taskspace-banner");
  const tsOwnershipDot = document.getElementById("ts-ownership-dot");
  const tsBannerName = document.getElementById("ts-banner-name");
  const btnTsOwnership = document.getElementById("btn-ts-ownership");
  const btnProfileChip = document.getElementById("btn-profile-chip");
  const profileChipDot = document.getElementById("profile-chip-dot");
  const profileChipName = document.getElementById("profile-chip-name");
  const sidebarEl = document.getElementById("sidebar");
  const btnBrowseMode = document.getElementById("btn-browse-mode");
  const humanTabCountEl = document.getElementById("human-tab-count");
  const btnAddTaskspace = document.getElementById("btn-add-taskspace");
  const taskspaceListEl = document.getElementById("taskspace-list");
  const btnAddProfile = document.getElementById("btn-add-profile");
  const newProfileForm = document.getElementById("new-profile-form");
  const newProfileInput = document.getElementById("new-profile-input");
  const profileListEl = document.getElementById("profile-list");
  const footerChromium = document.getElementById("footer-chromium");
  const footerEndpoints = document.getElementById("footer-endpoints");

  function getActiveTab() {
    if (!currentState || !currentState.activeTabId) {
      return null;
    }
    return currentState.allTabs.find((t) => t.tabId === currentState.activeTabId) || null;
  }

  function renderTabs(state) {
    tabStripEl.innerHTML = "";
    for (const tab of state.visibleTabs) {
      const btn = document.createElement("div");
      btn.className = `tab-item${tab.tabId === state.activeTabId ? " active" : ""}`;
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", String(tab.tabId === state.activeTabId));
      btn.title = `${tab.title}\n${tab.url}`;
      btn.addEventListener("click", () => {
        void api.activateTab(tab.tabId);
      });

      if (tab.isLoading) {
        const dot = document.createElement("span");
        dot.className = "tab-dot loading";
        btn.appendChild(dot);
      } else if (tab.favicon) {
        const img = document.createElement("img");
        img.className = "tab-favicon";
        img.src = tab.favicon;
        img.alt = "";
        img.onerror = () => img.remove();
        btn.appendChild(img);
      } else {
        const dot = document.createElement("span");
        dot.className = "tab-dot";
        btn.appendChild(dot);
      }

      if (tab.spaceId) {
        const badge = document.createElement("span");
        badge.className = "tab-label-badge";
        badge.textContent = tab.label;
        btn.appendChild(badge);
      }

      const titleSpan = document.createElement("span");
      titleSpan.className = "tab-title";
      titleSpan.textContent = tab.title || tab.url || "New Tab";
      btn.appendChild(titleSpan);

      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "tab-close";
      closeBtn.title = "Close Tab";
      closeBtn.textContent = "×";
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void api.closeTab(tab.tabId);
      });
      btn.appendChild(closeBtn);

      tabStripEl.appendChild(btn);
    }
  }

  function renderSidebar(state) {
    sidebarEl.classList.toggle("hidden", !state.sidebarOpen);
    btnSidebar.classList.toggle("active", state.sidebarOpen);

    const humanCount = state.allTabs.filter(
      (t) => t.spaceId === null && t.profileId === state.activeProfileId
    ).length;
    humanTabCountEl.textContent = String(humanCount);
    btnBrowseMode.classList.toggle("active", state.activeSpaceId === null);

    // TaskSpaces
    taskspaceListEl.innerHTML = "";
    if (state.taskSpaces.length === 0) {
      const hint = document.createElement("div");
      hint.className = "empty-hint";
      hint.textContent = "No active TaskSpaces. Agent sessions appear here live.";
      taskspaceListEl.appendChild(hint);
    } else {
      for (const space of state.taskSpaces) {
        const row = document.createElement("div");
        row.className = `nav-row${state.activeSpaceId === space.spaceId ? " active" : ""}`;
        row.addEventListener("click", () => {
          void api.selectTaskSpace(space.spaceId);
        });

        const left = document.createElement("div");
        left.className = "row-left";

        const dot = document.createElement("span");
        dot.className = `status-dot ${space.ownership === "human" ? "dot-human" : "dot-agent"}`;
        left.appendChild(dot);

        const textWrap = document.createElement("div");
        textWrap.className = "row-text";

        const title = document.createElement("span");
        title.className = "row-title";
        title.textContent = space.name;
        textWrap.appendChild(title);

        const sub = document.createElement("span");
        sub.className = "row-sub";
        sub.textContent = space.isolated
          ? `isolated · ${space.spaceId}`
          : `persist:${space.profileId}`;
        textWrap.appendChild(sub);

        left.appendChild(textWrap);
        row.appendChild(left);

        const right = document.createElement("div");
        right.className = "row-right";

        const count = document.createElement("span");
        count.className = "row-count";
        count.textContent = String(space.tabCount);
        right.appendChild(count);

        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "row-close";
        closeBtn.title = `Close ${space.name}`;
        closeBtn.textContent = "×";
        closeBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          void api.closeTaskSpace(space.spaceId);
        });
        right.appendChild(closeBtn);

        row.appendChild(right);
        taskspaceListEl.appendChild(row);
      }
    }

    // Profiles
    profileListEl.innerHTML = "";
    for (const profile of state.profiles) {
      const isCurrent = profile.id === state.activeProfileId;
      const row = document.createElement("div");
      row.className = `nav-row${isCurrent ? " active" : ""}`;
      row.addEventListener("click", () => {
        void api.switchProfile(profile.id);
      });

      const left = document.createElement("div");
      left.className = "row-left";

      const dot = document.createElement("span");
      dot.className = "profile-dot";
      dot.style.background = profile.color;
      left.appendChild(dot);

      const textWrap = document.createElement("div");
      textWrap.className = "row-text";

      const title = document.createElement("span");
      title.className = "row-title";
      title.textContent = profile.name;
      textWrap.appendChild(title);

      const sub = document.createElement("span");
      sub.className = "row-sub";
      sub.textContent = profile.partition;
      textWrap.appendChild(sub);

      left.appendChild(textWrap);
      row.appendChild(left);

      const right = document.createElement("div");
      right.className = "row-right";
      if (isCurrent) {
        const activeMark = document.createElement("span");
        activeMark.className = "row-count";
        activeMark.textContent = "●";
        activeMark.style.color = profile.color;
        right.appendChild(activeMark);
      } else if (profile.id !== "default") {
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "row-close";
        delBtn.title = `Delete ${profile.name}`;
        delBtn.textContent = "×";
        delBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          void api.deleteProfile(profile.id);
        });
        right.appendChild(delBtn);
      }
      row.appendChild(right);
      profileListEl.appendChild(row);
    }

    // Footer telemetry
    const chromeMajor = (state.chromiumVersion || "").split(".")[0] || "—";
    footerChromium.textContent = `Chromium ${chromeMajor} · Electron ${state.electronVersion}`;
    const apiPort = state.controlUrl ? new URL(state.controlUrl).port : "—";
    footerEndpoints.textContent = `CDP :${state.cdpPort} · API :${apiPort}`;
  }

  function renderNavbar(state) {
    const tab = getActiveTab();
    btnBack.disabled = !tab || !tab.canGoBack;
    btnForward.disabled = !tab || !tab.canGoForward;
    btnReload.disabled = !tab;

    if (tab && !isEditingAddress) {
      addressInput.value = tab.url === "gordian://newtab" ? "" : tab.url;
    } else if (!tab && !isEditingAddress) {
      addressInput.value = "";
    }

    const isSecure = Boolean(tab && tab.url.startsWith("https://"));
    securityIcon.classList.toggle("secure", isSecure);
    loadingBar.classList.toggle("active", Boolean(tab && tab.isLoading));
    cdpLabel.textContent = `CDP :${state.cdpPort}`;

    const activeProfile =
      state.profiles.find((p) => p.id === state.activeProfileId) || state.profiles[0];
    if (activeProfile) {
      profileChipDot.style.background = activeProfile.color;
      profileChipName.textContent = activeProfile.name;
    }

    const activeSpace = state.activeSpaceId
      ? state.taskSpaces.find((s) => s.spaceId === state.activeSpaceId)
      : null;

    if (activeSpace) {
      taskspaceBanner.classList.remove("hidden");
      taskspaceBanner.classList.toggle("human", activeSpace.ownership === "human");
      tsOwnershipDot.className = `status-dot ${
        activeSpace.ownership === "human" ? "dot-human" : "dot-agent"
      }`;
      tsBannerName.textContent = activeSpace.name;
      btnTsOwnership.textContent =
        activeSpace.ownership === "human" ? "Return to Agent" : "Take Over";
    } else {
      taskspaceBanner.classList.add("hidden");
    }
  }

  function render(state) {
    currentState = state;
    renderTabs(state);
    renderNavbar(state);
    renderSidebar(state);
  }

  // Event wiring
  btnSidebar.addEventListener("click", () => void api.toggleSidebar());
  btnProfileChip.addEventListener("click", () => void api.toggleSidebar());
  btnNewTab.addEventListener("click", () => void api.createTab());
  btnBrowseMode.addEventListener("click", () => void api.selectTaskSpace(null));

  btnBack.addEventListener("click", () => {
    const tab = getActiveTab();
    if (tab) void api.goBack(tab.tabId);
  });

  btnForward.addEventListener("click", () => {
    const tab = getActiveTab();
    if (tab) void api.goForward(tab.tabId);
  });

  btnReload.addEventListener("click", () => {
    const tab = getActiveTab();
    if (tab) void api.reloadTab(tab.tabId);
  });

  btnTsOwnership.addEventListener("click", () => {
    if (!currentState || !currentState.activeSpaceId) {
      return;
    }
    const space = currentState.taskSpaces.find((s) => s.spaceId === currentState.activeSpaceId);
    if (!space) {
      return;
    }
    const next = space.ownership === "human" ? "agent" : "human";
    void api.setTaskOwnership(space.spaceId, next);
  });

  btnAddTaskspace.addEventListener("click", () => {
    void api.createTaskSpace();
  });

  btnAddProfile.addEventListener("click", () => {
    const hidden = newProfileForm.classList.toggle("hidden");
    if (!hidden) {
      newProfileInput.value = "";
      newProfileInput.focus();
    }
  });

  newProfileForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const val = newProfileInput.value.trim();
    if (!val) {
      return;
    }
    await api.createProfile(val);
    newProfileInput.value = "";
    newProfileForm.classList.add("hidden");
  });

  addressInput.addEventListener("focus", () => {
    isEditingAddress = true;
    addressInput.select();
  });

  addressInput.addEventListener("blur", () => {
    isEditingAddress = false;
    if (currentState) {
      renderNavbar(currentState);
    }
  });

  addressInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      isEditingAddress = false;
      addressInput.blur();
    }
  });

  addressForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const raw = addressInput.value.trim();
    if (!raw) {
      return;
    }
    isEditingAddress = false;
    addressInput.blur();
    const tab = getActiveTab();
    if (tab) {
      await api.navigateTab(tab.tabId, raw);
    } else {
      await api.createTab(raw);
    }
  });

  api.onState((snapshot) => render(snapshot));
  api.onFocusAddressBar(() => {
    addressInput.focus();
    addressInput.select();
  });

  void api.getState().then((snapshot) => render(snapshot));
})();
