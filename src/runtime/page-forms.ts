/**
 * In-page functions behind GordianPage form actions. Each runs via `Runtime.callFunctionOn` with
 * the target element as `this` and validates before mutating, so a wrong call reports which method
 * fits instead of silently doing nothing (or, for selects, wiping the current selection).
 */

export interface CheckState {
  /** "radio" cannot be unchecked by clicking; the others toggle. */
  kind: "checkbox" | "radio" | "aria";
  checked: boolean | "mixed";
  /** Describes the element in errors, e.g. `<input type="checkbox" id="agree">`. */
  element: string;
}

/** How long check()/uncheck() wait for page scripts to settle the new state after the click. */
export const CHECK_SETTLE_MS = 500;
export const CHECK_POLL_MS = 50;

/** Shared in-page helpers: unwrap UA shadow parts and labels, and describe an element briefly. */
const ELEMENT_HELPERS = `
  function owner(el) {
    const root = el.getRootNode && el.getRootNode();
    if (root && root.host instanceof HTMLInputElement) return root.host;
    if (el instanceof HTMLLabelElement && el.control) return el.control;
    return el;
  }
  function describe(el) {
    const tag = el.tagName.toLowerCase();
    const type = el instanceof HTMLInputElement ? ' type="' + el.type + '"' : "";
    const id = el.id ? ' id="' + el.id + '"' : "";
    return "<" + tag + type + id + ">";
  }
`;

/** Returns null when `fill` can set a value on the element, else the reason and the right method. */
export const FILL_REJECT_FN = `function() {
  ${ELEMENT_HELPERS}
  const el = owner(this);
  const what = describe(el);
  if (el instanceof HTMLInputElement) {
    switch (el.type) {
      case "checkbox":
      case "radio":
        return what + " is a " + el.type + "; use check() or uncheck() (CLI: gordian check|uncheck).";
      case "button":
      case "submit":
      case "reset":
      case "image":
        return what + " is a button; use click().";
      case "file":
        return what + " is a file input; use setInputFiles() (CLI: gordian upload).";
      default:
        return null;
    }
  }
  if (el instanceof HTMLTextAreaElement || el.isContentEditable) return null;
  if (el instanceof HTMLSelectElement) return what + " is a drop-down list; use selectOption() (CLI: gordian select).";
  if (el instanceof HTMLButtonElement) return what + " is a button; use click().";
  return what + " is not a text field, text area or editable element.";
}`;

/**
 * Matches every requested option before touching the element; returns `{ selected }` or
 * `{ error }`. On error the existing selection is left exactly as it was.
 */
export const SELECT_OPTIONS_FN = `function(specs) {
  ${ELEMENT_HELPERS}
  const el = owner(this);
  if (!(el instanceof HTMLSelectElement)) {
    return { error: describe(el) + " is not a drop-down list (<select>); selectOption() only works on <select>." };
  }
  if (specs.length > 1 && !el.multiple) {
    return { error: describe(el) + " accepts one option, but " + specs.length + " were given." };
  }
  const options = Array.from(el.options);
  const matches = [];
  for (const spec of specs) {
    const match = typeof spec.index === "number"
      ? options[spec.index]
      : options.find((o) =>
          (spec.value !== undefined && o.value === spec.value) ||
          (spec.label !== undefined && o.text.trim() === spec.label));
    if (!match) {
      const wanted = typeof spec.index === "number" ? "index " + spec.index : JSON.stringify(spec.value ?? spec.label);
      const available = options.map((o) => JSON.stringify(o.text.trim())).join(", ") || "none";
      return { error: "No option " + wanted + " in " + describe(el) + ". Available: " + available + "." };
    }
    if (match.disabled) {
      return { error: "Option " + JSON.stringify(match.text.trim()) + " in " + describe(el) + " is disabled." };
    }
    matches.push(match);
  }
  for (const opt of options) opt.selected = matches.includes(opt);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { selected: matches.map((m) => m.value) };
}`;

/** Reads the checked state of a checkbox, radio, ARIA checkbox/switch/radio, or a label for one. */
export const READ_CHECK_STATE_FN = `function() {
  ${ELEMENT_HELPERS}
  const el = owner(this);
  const element = describe(el);
  if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
    return { kind: el.type, checked: el.type === "checkbox" && el.indeterminate ? "mixed" : el.checked, element };
  }
  const role = el.getAttribute("role");
  if (["checkbox", "switch", "radio", "menuitemcheckbox", "menuitemradio"].includes(role)) {
    const aria = el.getAttribute("aria-checked");
    return { kind: role.endsWith("radio") ? "radio" : "aria", checked: aria === "mixed" ? "mixed" : aria === "true", element };
  }
  return { error: element + " is not a checkbox, radio button or switch; use click() instead." };
}`;
