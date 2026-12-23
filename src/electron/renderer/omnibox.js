// Address bar: Chrome-style URL display (scheme and "www." hidden, host emphasised) and editing behaviour.
(() => {
  const NEWTAB_URL = "gordian://newtab";
  const INTERNAL_PREFIX = "gordian://";

  /** Splits a URL into the emphasised host and the de-emphasised remainder. */
  function formatUrl(url) {
    if (!url || url === NEWTAB_URL) {
      return { host: "", rest: "" };
    }
    if (url.startsWith(INTERNAL_PREFIX)) {
      return { host: url, rest: "" };
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return { host: url, rest: "" };
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return { host: url, rest: "" };
    }
    const host = parsed.host.replace(/^www\./, "");
    const tail = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    return { host, rest: tail === "/" ? "" : tail };
  }

  /** Which site-information icon and tooltip a URL gets. */
  function describeSite(url) {
    if (!url || url === NEWTAB_URL) {
      return { icon: "#i-search", title: "Search or type a URL" };
    }
    if (url.startsWith("https:")) {
      return { icon: "#i-tune", title: "View site information" };
    }
    if (url.startsWith("http:")) {
      return { icon: "#i-info", title: "Your connection to this site is not secure" };
    }
    return { icon: "#i-page", title: "View site information" };
  }

  function create({ form, input, display, siteInfoIcon, siteInfo, onNavigate }) {
    let editing = false;
    let currentUrl = "";

    const editableValue = () => (currentUrl === NEWTAB_URL ? "" : currentUrl);

    function paint() {
      const site = describeSite(currentUrl);
      siteInfoIcon.setAttribute("href", site.icon);
      siteInfo.title = site.title;
      if (editing) {
        return;
      }
      const { host, rest } = formatUrl(currentUrl);
      input.value = editableValue();
      input.classList.toggle("has-display", Boolean(host));
      display.replaceChildren();
      if (host) {
        const hostEl = document.createElement("span");
        hostEl.textContent = host;
        const restEl = document.createElement("span");
        restEl.className = "url-rest";
        restEl.textContent = rest;
        display.append(hostEl, restEl);
      }
    }

    function beginEditing() {
      editing = true;
      form.classList.add("focused");
      input.value = editableValue();
      input.select();
    }

    // First click selects the whole URL (Chrome); later clicks place the caret normally.
    input.addEventListener("mousedown", (event) => {
      if (document.activeElement !== input) {
        event.preventDefault();
        input.focus();
      }
    });
    input.addEventListener("focus", () => beginEditing());
    input.addEventListener("blur", () => {
      editing = false;
      form.classList.remove("focused");
      paint();
    });
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") {
        return;
      }
      event.preventDefault();
      if (input.value !== editableValue()) {
        input.value = editableValue();
        input.select();
      } else {
        input.blur();
      }
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const raw = input.value.trim();
      if (!raw) {
        return;
      }
      input.blur();
      onNavigate(raw);
    });

    return {
      render(url) {
        currentUrl = url || "";
        paint();
      },
      focus() {
        input.focus();
        input.select();
      }
    };
  }

  window.GordianOmnibox = { create, formatUrl };
})();
