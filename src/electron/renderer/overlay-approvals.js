// Approval popovers: site permission and external-app bubbles, page messages (alert/confirm/prompt) and sign-in.
(() => {
  /** Shown over the page; Esc answers "Cancel" and clicking elsewhere never dismisses them. */
  const PAGE_DIALOG_KINDS = new Set(["dialog", "basic-auth"]);

  function hostOf(origin) {
    try {
      const url = new URL(origin);
      return url.protocol === "http:" || url.protocol === "https:" ? url.host : "";
    } catch (err) {
      console.warn("Gordian: request origin is not a URL", err);
      return "";
    }
  }

  function create({ api, el, icon, report }) {
    /** The open page dialog's form, so Esc and Enter can reach it from anywhere in the overlay. */
    let activeForm = null;

    function button(label, style, decision, type = "button") {
      const node = el("button", `btn ${style}`, label);
      node.type = type;
      node.dataset.decision = decision;
      return node;
    }

    function answer(approval, form, decision, extra) {
      // One answer per request: a second click would hit an already-resolved approval.
      const controls = [...form.querySelectorAll("button, input")];
      for (const control of controls) control.disabled = true;
      void api.resolveApproval(approval.id, decision, extra).catch((err) => {
        report(`${decision} request`)(err);
        for (const control of controls) control.disabled = false;
      });
    }

    function renderBubble(panel, approval, data, close) {
      panel.className = "panel bubble";
      const host = hostOf(approval.origin) || approval.origin;
      const external = approval.kind === "external-protocol";
      const closeBtn = el("button", "bubble-close");
      closeBtn.type = "button";
      closeBtn.title = "Close";
      closeBtn.setAttribute("aria-label", "Close");
      closeBtn.appendChild(icon("#i-close"));
      closeBtn.addEventListener("click", () => close());
      const head = el("div", "bubble-head");
      const body = el("div", "bubble-body");
      if (external) {
        const heading = data.externalApp ? `Open ${data.externalApp}?` : "Open this link in another app?";
        head.append(el("div", "bubble-origin", heading), closeBtn);
        body.append(el("span", "bubble-title", `${host} wants to open this application.`));
      } else {
        head.append(el("div", "bubble-origin", host), closeBtn);
        body.append(icon(approval.kind === "download" ? "#i-download" : "#i-shield"), el("span", "bubble-title", approval.title));
      }
      const actions = el("div", "bubble-actions");
      const choices = external
        ? [["Cancel", "deny", "btn-outline"], ["Open", "allow", "btn-tonal"]]
        : [["Deny", "deny", "btn-outline"], ["Allow", "allow", "btn-tonal"]];
      for (const [label, decision, style] of choices) {
        const node = button(label, style, decision);
        node.addEventListener("click", () => answer(approval, actions, decision));
        actions.appendChild(node);
      }
      panel.replaceChildren(head, body, actions);
    }

    function dialogForm(panel, approval, onSubmit) {
      panel.className = "panel dialog";
      panel.setAttribute("role", "alertdialog");
      const form = el("form", "dialog-form");
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        onSubmit();
      });
      panel.replaceChildren(form);
      activeForm = { form, cancel: () => answer(approval, form, "deny") };
      return form;
    }

    function renderPageMessage(panel, approval) {
      const type = approval.detail.dialogType;
      const host = hostOf(approval.origin);
      let input = null;
      const form = dialogForm(panel, approval, () =>
        answer(approval, form, "allow", input ? { promptText: input.value } : undefined)
      );
      form.append(
        el("div", "dialog-title", host ? `${host} says` : "This page says"),
        el("div", "dialog-message", String(approval.detail.message ?? ""))
      );
      if (type === "prompt") {
        input = el("input", "field dialog-input");
        input.value = String(approval.detail.defaultPrompt ?? "");
        input.setAttribute("aria-label", "Your answer");
        form.appendChild(input);
      }
      const actions = el("div", "bubble-actions");
      if (type !== "alert") {
        const cancel = button("Cancel", "btn-outline", "deny");
        cancel.addEventListener("click", () => answer(approval, form, "deny"));
        actions.appendChild(cancel);
      }
      const ok = button("OK", "btn-primary", "allow", "submit");
      actions.appendChild(ok);
      form.appendChild(actions);
      return () => (input ? (input.focus(), input.select()) : ok.focus());
    }

    function labelledField(label, type, autocomplete) {
      const wrap = el("label", "dialog-field");
      const input = el("input", "field");
      input.type = type;
      input.autocomplete = autocomplete;
      input.spellcheck = false;
      wrap.append(el("span", "dialog-label", label), input);
      return { wrap, input };
    }

    function renderSignIn(panel, approval) {
      const detail = approval.detail;
      const username = labelledField("Username", "text", "username");
      const password = labelledField("Password", "password", "current-password");
      const form = dialogForm(panel, approval, () => {
        const credentials = { username: username.input.value, password: password.input.value };
        // Nothing typed here stays on screen once it has been handed to the site.
        username.input.value = "";
        password.input.value = "";
        answer(approval, form, "allow", credentials);
      });
      const subtitle = detail.isProxy
        ? `The proxy ${detail.host} requires a username and password`
        : approval.origin;
      form.append(el("div", "dialog-title", "Sign in"), el("div", "dialog-sub", subtitle));
      if (!detail.isProxy && approval.origin.startsWith("http:")) {
        form.appendChild(el("div", "dialog-sub", "Your connection to this site isn't private"));
      }
      const actions = el("div", "bubble-actions");
      const cancel = button("Cancel", "btn-outline", "deny");
      cancel.addEventListener("click", () => answer(approval, form, "deny"));
      const signIn = button("Sign in", "btn-primary", "allow", "submit");
      signIn.disabled = true;
      username.input.addEventListener("input", () => {
        signIn.disabled = username.input.value.trim() === "";
      });
      actions.append(cancel, signIn);
      form.append(username.wrap, password.wrap, actions);
      return () => username.input.focus();
    }

    return {
      render(panel, approval, data, close) {
        activeForm = null;
        panel.removeAttribute("style");
        panel.setAttribute("role", "dialog");
        if (PAGE_DIALOG_KINDS.has(approval.kind)) {
          const focus = approval.kind === "dialog" ? renderPageMessage(panel, approval) : renderSignIn(panel, approval);
          // After the panel is visible, so focus lands on a rendered control.
          setTimeout(focus, 0);
          return;
        }
        renderBubble(panel, approval, data, close);
      },

      /** Esc cancels and Enter confirms a page dialog wherever focus is in the overlay. Returns true if handled. */
      handleKey(event) {
        if (!activeForm || !activeForm.form.isConnected) return false;
        if (event.key === "Escape") {
          event.preventDefault();
          activeForm.cancel();
          return true;
        }
        if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement || event.target instanceof HTMLInputElement)) {
          event.preventDefault();
          activeForm.form.requestSubmit();
          return true;
        }
        return false;
      },

      reset() {
        activeForm = null;
      }
    };
  }

  window.GordianApprovalViews = { create };
})();
