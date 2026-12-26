import type { Page } from "playwright-core";
import type { FieldKind, FormField } from "../types.js";

/**
 * Reads every visible field on the page and stamps each control with data-jobhunt-key.
 *
 * Reading again keeps the keys already given out and never reuses one, so a caller can tell new fields from
 * old ones. All inputs of a radio or checkbox group carry the group's key, in the same order as `options`:
 * option i is the i-th element with that key. A question answered with toggle buttons reads as a radio group
 * whose elements are those buttons.
 */
export async function readForm(page: Page): Promise<FormField[]> {
  // tsx (esbuild keepNames) wraps nested functions in calls to a module-level __name helper, which does not
  // exist in the browser. This is a string so that it is not rewritten itself.
  await page.evaluate("globalThis.__name ??= (fn) => fn");
  return page.evaluate(readFieldsInPage);
}

/** Runs in the browser: must not use anything declared outside its own body. */
function readFieldsInPage(): FormField[] {
  const KEY = "data-jobhunt-key";
  const NEXT_KEY = "data-jobhunt-next-key";
  const CONTROLS =
    "input:not([type=hidden], [type=submit], [type=button], [type=reset], [type=image]), select, textarea, [role=combobox]";
  const GROUPS = "fieldset, [role=group], [role=radiogroup]";

  /** `elements` are what the user sees as the label; they decide whether a visually hidden input counts. */
  interface Label {
    text: string;
    elements: Element[];
  }

  // An ARIA 1.1 combobox is a wrapper around the input that takes the typing; the input is the control.
  const controls = [...document.querySelectorAll<HTMLElement>(CONTROLS)].filter(
    (el) => el.matches("input, select, textarea") || !el.querySelector("input, textarea"),
  );

  function kindOf(el: HTMLElement): FieldKind {
    if (el instanceof HTMLSelectElement) return "select";
    if (el.closest("[role=combobox]")) return "combobox";
    if (el instanceof HTMLTextAreaElement) return "textarea";
    if (!(el instanceof HTMLInputElement)) return "text";
    switch (el.type) {
      case "email":
      case "tel":
      case "url":
      case "number":
      case "radio":
      case "checkbox":
      case "file":
        return el.type;
      default:
        return "text";
    }
  }

  function isVisible(el: Element): boolean {
    // A focusable field may be fading in, but a transparent one taken out of the tab order is a honeypot.
    const opacityProperty = el.getAttribute("tabindex") === "-1";
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty })) return false;
    const box = el.getBoundingClientRect();
    if (box.right + scrollX <= 0 || box.bottom + scrollY <= 0) return false;
    for (let node: Element | null = el; node && node !== document.body; node = node.parentElement) {
      const { width, height } = node.getBoundingClientRect();
      const collapsed = width <= 1 || height <= 1;
      if (collapsed && (node === el || getComputedStyle(node).overflow !== "visible")) return false;
    }
    return true;
  }

  function rawText(root: Element): string {
    let text = "";
    for (const node of root.childNodes) {
      if (node instanceof Text) text += node.data;
      if (!(node instanceof Element)) continue;
      if (node.matches("input, select, textarea, button, [role=button], [role=combobox], [role=listbox], script, style, svg")) continue;
      // Inside an upload's label, a link is the styled "Attach" button rather than part of the question.
      if (node.matches("a") && node.closest("label")?.querySelector("input[type=file]")) continue;
      const { display } = getComputedStyle(node);
      if (display === "none") continue;
      text += display === "inline" ? rawText(node) : ` ${rawText(node)} `;
    }
    // Some forms draw the required marker in CSS.
    return /[*✱]/.test(getComputedStyle(root, "::after").content) ? `${text}*` : text;
  }

  function labelFrom(elements: Element[]): Label | undefined {
    const text = elements.map(rawText).join(" ").replace(/\s+/g, " ").trim();
    return text ? { text, elements } : undefined;
  }

  function labelledBy(el: Element): Label | undefined {
    const ids = el.getAttribute("aria-labelledby")?.split(/\s+/) ?? [];
    return labelFrom(ids.flatMap((id) => document.getElementById(id) ?? []));
  }

  function attributeLabel(el: Element, attribute: string): Label | undefined {
    const text = el.getAttribute(attribute)?.replace(/\s+/g, " ").trim();
    return text ? { text, elements: el.parentElement ? [el.parentElement] : [] } : undefined;
  }

  function labelElement(el: HTMLElement): Label | undefined {
    const forId = el.id ? [...document.querySelectorAll("label")].filter((label) => label.htmlFor === el.id) : [];
    const wrapping = el.closest("label");
    for (const label of wrapping ? [...forId, wrapping] : forId) {
      const found = labelFrom([label]);
      if (found) return found;
    }
    return undefined;
  }

  /** The text just before the field, for markup that ties no label to it. Stops at the previous field. */
  function precedingText(members: HTMLElement[]): Label | undefined {
    const [first] = members;
    let node: Element | null = first ?? null;
    while (node?.parentElement && members.some((m) => !node?.parentElement?.contains(m))) node = node.parentElement;
    for (; node && !node.matches("form, body"); node = node.parentElement) {
      for (let before = node.previousElementSibling; before; before = before.previousElementSibling) {
        if (before.matches(CONTROLS) || before.querySelector(CONTROLS)) return undefined;
        if (before.matches("button, [role=button], script, style")) continue;
        if (before instanceof HTMLLabelElement && members.some((m) => m.id && m.id === before.htmlFor)) continue;
        const found = labelFrom([before]);
        if (found) return found;
      }
    }
    return undefined;
  }

  function containerLabel(container: Element): Label | undefined {
    const legend = container.querySelector(":scope > legend");
    return labelledBy(container) ?? (legend ? labelFrom([legend]) : undefined) ?? attributeLabel(container, "aria-label");
  }

  /** The enclosing group element, when the field is all it holds. A fieldset around a whole section is not one. */
  function ownContainer(members: HTMLElement[]): Element | undefined {
    const container = members[0]?.closest(GROUPS);
    if (!container) return undefined;
    const inside = controls.filter((el) => container.contains(el));
    return inside.length === members.length && inside.every((el) => members.includes(el)) ? container : undefined;
  }

  function controlLabel(el: HTMLElement): Label | undefined {
    const own = labelledBy(el) ?? labelElement(el);
    // A hidden "Attach" label beside a styled button names the button; the question is on the group around it.
    if (kindOf(el) === "file" && !own?.elements.some(isVisible)) {
      const container = ownContainer([el]);
      const question = container && containerLabel(container);
      if (question) return question;
    }
    const host = el.closest("[role=combobox]");
    return (
      own ??
      (host ? labelledBy(host) ?? attributeLabel(host, "aria-label") : undefined) ??
      attributeLabel(el, "aria-label")
    );
  }

  /** For a field without a label of its own. A form can put the same "Type your response" in every box, so the text above comes first. */
  function nearbyLabel(el: HTMLElement, group: HTMLElement[]): Label | undefined {
    const above = precedingText(group);
    const placeholder = attributeLabel(el, "placeholder");
    // A heading is about the whole section, so there the placeholder says more.
    const isHeading = above?.elements.some((e) => e.matches("h1, h2, h3, h4, h5, h6, header") || e.querySelector("h1, h2, h3, h4, h5, h6"));
    return isHeading ? placeholder ?? above : above ?? placeholder;
  }

  function isUsable(el: HTMLElement): boolean {
    if (el.matches(":disabled")) return false;
    const kind = kindOf(el);
    if (kind !== "file" && el.closest("[aria-hidden=true]")) return false;
    if (isVisible(el)) return true;
    // Styled uploads, radios, checkboxes and dropdowns hide the real input and show its label instead.
    if (kind !== "file" && kind !== "radio" && kind !== "checkbox" && kind !== "combobox") return false;
    const label = controlLabel(el) ?? nearbyLabel(el, [el]);
    return label?.elements.some(isVisible) ?? false;
  }

  /** Every input that answers the same question as `el`, itself included. */
  function groupOf(el: HTMLElement): HTMLElement[] {
    if (!(el instanceof HTMLInputElement) || (el.type !== "radio" && el.type !== "checkbox")) return [el];
    const sameType = controls.filter((other) => other instanceof HTMLInputElement && other.type === el.type);
    const sameName = sameType.filter(
      (other) => other instanceof HTMLInputElement && other.form === el.form && el.name !== "" && other.name === el.name,
    );
    if (sameName.length > 1) return sameName;
    const container = el.closest(GROUPS);
    const inContainer = sameType.filter((other) => container?.contains(other));
    return inContainer.length > 1 && ownContainer(inContainer) ? inContainer : [el];
  }

  /** The buttons that stand for a hidden checkbox, as in Ashby's Yes/No. The checkbox alone cannot tell "No" from no answer. */
  function togglesFor(group: HTMLElement[]): HTMLElement[] {
    const container = group.length === 1 && group[0]?.matches("[type=checkbox]") && !isVisible(group[0]) ? ownContainer(group) : undefined;
    const toggles = [...(container?.querySelectorAll<HTMLElement>("button[aria-pressed]:not(:disabled)") ?? [])].filter(isVisible);
    return toggles.length > 1 ? toggles : [];
  }

  function optionLabel(el: HTMLElement): string {
    if (el instanceof HTMLButtonElement) return el.innerText.replace(/\s+/g, " ").trim();
    return controlLabel(el)?.text ?? (el instanceof HTMLInputElement ? el.value : "");
  }

  function optionsOf(kind: FieldKind, members: HTMLElement[]): string[] {
    if (kind === "radio" || kind === "checkboxes") return members.map(optionLabel);
    const [el] = members;
    if (!(el instanceof HTMLSelectElement)) return [];
    return [...el.options]
      .filter((option) => option.value !== "" && !option.disabled)
      .map((option) => option.label.replace(/\s+/g, " ").trim())
      .filter((label) => label !== "");
  }

  function isRequired(label: string, sources: Element[]): boolean {
    if (/\(optional\)/i.test(label)) return false;
    return /[*✱]|\(required\)/i.test(label) || sources.some((el) => el.matches("[required], [aria-required=true]"));
  }

  // The counter outlives the fields, so the key of a removed field is not given to a new one.
  let nextKey = Number(document.documentElement.getAttribute(NEXT_KEY) ?? 1);
  const usedKeys = new Set<string>();

  function stamp(group: HTMLElement[], members: HTMLElement[]): string {
    const existing = group.map((el) => el.getAttribute(KEY)).find((key) => key !== null && /^f\d+$/.test(key) && !usedKeys.has(key));
    const key = existing ?? `f${nextKey++}`;
    usedKeys.add(key);
    // An option that has since been hidden must not shift the others out of step with `options`.
    for (const el of group) el.removeAttribute(KEY);
    for (const el of members) el.setAttribute(KEY, key);
    return key;
  }

  const fields: FormField[] = [];
  const seen = new Set<HTMLElement>();
  for (const el of controls) {
    if (seen.has(el)) continue;
    const group = groupOf(el);
    for (const member of group) seen.add(member);
    const inputs = group.filter(isUsable);
    const [first] = inputs;
    if (!first) continue;

    const toggles = togglesFor(group);
    const members = toggles.length ? toggles : inputs;
    const controlKind = toggles.length ? "radio" : kindOf(first);
    const kind = controlKind === "checkbox" && group.length > 1 ? "checkboxes" : controlKind;
    const isGroup = kind === "radio" || kind === "checkboxes";
    const container = ownContainer(group);
    const question = container && containerLabel(container);
    const label = isGroup ? question ?? precedingText(group) : controlLabel(first) ?? nearbyLabel(first, group);
    const text = label?.text ?? "";
    // A lone checkbox can sit in a fieldset whose legend carries the required marker.
    const requiredText = kind === "checkbox" ? `${text} ${question?.text ?? ""}` : text;
    const host = first.closest("[role=combobox]");
    const firstName = first.getAttribute("name");
    const sharedName = group.every((m) => m.getAttribute("name") === firstName) ? firstName : null;
    const name = sharedName || (isGroup ? container?.id : first.id);

    fields.push({
      key: stamp([...group, ...toggles], members),
      label: text.replace(/(\s*([*✱]|\(required\)))+$/i, ""),
      kind,
      required: isRequired(requiredText, [...inputs, ...(container ? [container] : []), ...(host ? [host] : [])]),
      options: optionsOf(kind, members),
      ...(name ? { name } : {}),
    });
  }
  document.documentElement.setAttribute(NEXT_KEY, String(nextKey));
  return fields;
}
