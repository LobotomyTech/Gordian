// Browser frame controller: toolbar state, popovers (profile, extensions, approval bubble) and tab strip wiring.
(() => {
  const bridge = window.gordian;
  if (!bridge) {
    return;
  }
  // UI actions are fire-and-forget; log failures with the action name instead of leaving rejections unhandled.
  const api = Object.fromEntries(
    Object.entries(bridge).map(([name, fn]) => [
      name,
      (...args) => {
        const result = fn(...args);
        return result && typeof result.catch === "function"
          ? result.catch((err) => console.error(`Gordian: ${name} failed:`, err))
          : result;
      }
    ])
  );

  const NEWTAB_URL = "gordian://newtab";
  /** Requests shown as a dialog over the page (like Chrome's page messages and sign-in) instead of a bubble. */
  const PAGE_DIALOG_KINDS = new Set(["dialog", "basic-auth"]);
  const byId = (id) => document.getElementById(id);
  const tabsEl = byId("tabs");
  const btnBack = byId("btn-back");
  const btnForward = byId("btn-forward");
  const btnReload = byId("btn-reload");
  const reloadIcon = byId("reload-icon");
  const btnAvatar = byId("btn-avatar");
  const avatarEl = byId("avatar");
  const btnExtensions = byId("btn-extensions");
  const btnMenu = byId("btn-menu");
  const siteInfo = byId("site-info");

  let state = null;
  /** Popover currently shown in the overlay ({kind, approvalId}) or null. */
  let overlay = null;
  /** Approvals the person closed without answering; they stay reachable from the site-info button. */
  const dismissedApprovals = new Set();

  const omnibox = window.GordianOmnibox.create({
    form: byId("omnibox"),
    input: byId("address-input"),
    display: byId("address-display"),
    siteInfo,
    siteInfoIcon: byId("site-info-icon"),
    onNavigate: (raw) => {
      const tab = activeTab();
      void (tab ? api.navigateTab(tab.tabId, raw) : api.createTab(raw));
    }
  });

  function activeTab() {
    if (!state || !state.activeTabId) return null;
    return state.allTabs.find((t) => t.tabId === state.activeTabId) || null;
  }

  function anchorOf(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  }

  function renderToolbar() {
    const tab = activeTab();
    btnBack.disabled = !tab || !tab.canGoBack;
    btnForward.disabled = !tab || !tab.canGoForward;
    btnReload.disabled = !tab;
    const loading = Boolean(tab && tab.isLoading);
    reloadIcon.setAttribute("href", loading ? "#i-stop" : "#i-reload");
    btnReload.title = loading ? "Stop loading this page" : "Reload this page";
    omnibox.render(tab ? tab.url : "");

    const profile = state.profiles.find((p) => p.id === state.activeProfileId) || state.profiles[0];
    if (profile) {
      avatarEl.textContent = profile.name.slice(0, 1).toUpperCase();
      avatarEl.style.background = profile.color;
      btnAvatar.title = profile.name;
    }
  }

  /** The pending approval to show for the active tab; agent-owned groups are answered through the API instead. */
  function approvalForActiveTab() {
    const tab = activeTab();
    if (!tab) return null;
    if (tab.spaceId) {
      const space = state.taskSpaces.find((s) => s.spaceId === tab.spaceId);
      if (!space || space.ownership !== "human") return null;
    }
    return (state.pendingApprovals || []).find((a) => a.tabId === tab.tabId) || null;
  }

  function syncApprovalBubble() {
    const approval = approvalForActiveTab();
    const asDialog = Boolean(approval && PAGE_DIALOG_KINDS.has(approval.kind));
    siteInfo.classList.toggle("attention", Boolean(approval) && !asDialog);
    if (approval && !asDialog) siteInfo.title = approval.title;
    if (overlay && overlay.kind !== "approval") return;
    if (!approval || dismissedApprovals.has(approval.id)) {
      if (overlay) void api.closeOverlay("approval");
      return;
    }
    if (overlay && overlay.approvalId === approval.id) return;
    openOverlay(
      asDialog
        ? { kind: "approval", anchor: anchorOf(document.querySelector(".frame")), approvalId: approval.id, placement: "page" }
        : { kind: "approval", anchor: anchorOf(siteInfo), approvalId: approval.id, placement: "anchor" }
    );
  }

  function openOverlay(request) {
    overlay = { kind: request.kind, approvalId: request.approvalId || null };
    void api.openOverlay(request);
  }

  function toggleMenu(kind, button, extra) {
    if (overlay && overlay.kind === kind) {
      void api.closeOverlay(kind);
      return;
    }
    openOverlay({ kind, anchor: anchorOf(button), ...extra });
  }

  function handleOverlayChanged(current) {
    const previous = overlay;
    overlay = current;
    // Closing the bubble while still on its tab means "not now"; switching tabs does not.
    // Page dialogs can only be answered, never set aside.
    if (previous && previous.kind === "approval" && !current) {
      const approval = approvalForActiveTab();
      if (approval && approval.id === previous.approvalId && !PAGE_DIALOG_KINDS.has(approval.kind)) {
        dismissedApprovals.add(approval.id);
      }
    }
    btnAvatar.classList.toggle("open", Boolean(current && current.kind === "profile"));
    btnExtensions.classList.toggle("open", Boolean(current && current.kind === "extensions"));
    if (!current && state) syncApprovalBubble();
  }

  function render(next) {
    if (!next) return;
    state = next;
    window.GordianTabStrip.render(tabsEl, state, api);
    renderToolbar();
    syncApprovalBubble();
  }

  function withActiveTab(action) {
    return () => {
      const tab = activeTab();
      if (tab) void action(tab);
    };
  }

  byId("btn-new-tab").addEventListener("click", () => void api.createTab());
  btnBack.addEventListener("click", withActiveTab((tab) => api.goBack(tab.tabId)));
  btnForward.addEventListener("click", withActiveTab((tab) => api.goForward(tab.tabId)));
  btnReload.addEventListener("click", withActiveTab((tab) => api.reloadTab(tab.tabId)));
  byId("btn-home").addEventListener("click", withActiveTab((tab) => api.navigateTab(tab.tabId, NEWTAB_URL)));
  btnAvatar.addEventListener("click", () => toggleMenu("profile", btnAvatar));
  btnExtensions.addEventListener("click", () => toggleMenu("extensions", btnExtensions));
  btnMenu.addEventListener("click", () => {
    const r = btnMenu.getBoundingClientRect();
    void api.showToolbarMenu({ x: r.left, y: r.bottom });
  });
  siteInfo.addEventListener("click", () => {
    const approval = state && approvalForActiveTab();
    if (!approval) return;
    dismissedApprovals.delete(approval.id);
    syncApprovalBubble();
  });

  api.onState((snapshot) => render(snapshot));
  api.onOverlayChanged(handleOverlayChanged);
  api.onFocusAddressBar(() => omnibox.focus());
  api.onShellCommand((command) => {
    if (command === "new-profile") {
      openOverlay({ kind: "profile", anchor: anchorOf(btnAvatar), focusNewProfile: true });
    }
  });

  void api.getState().then((snapshot) => render(snapshot));
})();
