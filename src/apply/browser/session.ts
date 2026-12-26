import { setTimeout as sleep } from "node:timers/promises";
import type { Browser, Locator, Page } from "playwright-core";
import { norm, pickClearOption } from "../../answers/lookup.js";
import type { Job } from "../../match/prefilter.js";
import type { ApplyMode, AtsAdapter, Blocker, FieldFill, FillResult, FormField, FormSession, SubmitResult } from "../types.js";
import { captchaBlocker, detectBlocker, missingPageBlocker, offSiteBlocker } from "./blockers.js";
import { openGuardedContext } from "./pii-guard.js";
import { readForm } from "./read-form.js";

export interface SessionOptions {
  mode: ApplyMode;
  /** Personal data no request may carry in a dry run: email, phone number, full name. */
  guardTokens: string[];
  navTimeoutMs?: number;
  confirmTimeoutMs?: number;
}
export type OpenedSession = { kind: "session"; session: FormSession } | { kind: "blocked"; blocker: Blocker };

const ACTION_TIMEOUT_MS = 5000;
const OPTIONS_TIMEOUT_MS = 3000;
const SETTLE_TIMEOUT_MS = 1000;
const POLL_MS = 100;

/** Opens the job's application form in a browser context of its own, or says what is in the way. */
export async function openFormSession(
  browser: Browser,
  adapter: AtsAdapter,
  job: Pick<Job, "id">,
  opts: SessionOptions,
): Promise<OpenedSession> {
  const { mode, guardTokens, navTimeoutMs = 30_000, confirmTimeoutMs = 20_000 } = opts;
  const formUrl = adapter.formUrl(job);
  if (!formUrl) return { kind: "blocked", blocker: { kind: "unexpected", detail: "could not build a form URL" } };

  const contextOptions = { locale: "en-US", viewport: { width: 1280, height: 900 } };
  const { context, guard } =
    mode === "dry_run"
      ? await openGuardedContext(browser, guardTokens, contextOptions)
      : { context: await browser.newContext({ ...contextOptions, serviceWorkers: "block" }), guard: undefined };
  const close = guard?.close ?? (() => context.close());
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(ACTION_TIMEOUT_MS);

    // Followed rather than taken from goto, because the adapter may load a second address.
    let status: number | undefined;
    page.on("response", (response) => {
      const request = response.request();
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) status = response.status();
    });

    await page.goto(formUrl, { timeout: navTimeoutMs, waitUntil: "domcontentloaded" });
    const blocker = await reachForm(page, adapter, job, () => status);
    if (blocker) {
      await close();
      return { kind: "blocked", blocker };
    }

    let submitted = false;
    const session: FormSession = {
      url: () => page.url(),
      blocker: () => detectBlocker(page, adapter, status),
      readFields: () => readFields(page, adapter),
      fill: (fill) => {
        guard?.stopSending();
        // A search-as-you-type box only works if the site gets to see what is typed into it.
        const searches = fill.field.kind === "combobox" || adapter.suggestions?.(page, fill.field) !== undefined;
        if (fill.field.kind !== "file" && !searches) guard?.protect(fill.value);
        return fillField(page, adapter, fill);
      },
      screenshot: async (path) => {
        await page.screenshot({ path, fullPage: true, timeout: navTimeoutMs });
      },
      submit: async () => {
        if (mode === "dry_run") throw new Error("submit is disabled in a dry run");
        if (submitted) throw new Error("this form was already submitted");
        submitted = true;
        return submitForm(page, adapter, status, confirmTimeoutMs);
      },
      blockedRequests: () => guard?.blocked() ?? [],
      close,
    };
    return { kind: "session", session };
  } catch (err) {
    await close();
    throw err;
  }
}

async function reachForm(
  page: Page,
  adapter: AtsAdapter,
  job: Pick<Job, "id">,
  status: () => number | undefined,
): Promise<Blocker | undefined> {
  const missing = missingPageBlocker(status());
  if (missing) return missing;
  // Being off site is not final yet: the adapter may know a second address for the form.
  const landed = await detectBlocker(page, adapter, status());
  if (landed && landed.kind !== "off_site") return landed;

  let failure: string | undefined;
  try {
    await adapter.reachForm(page, job);
  } catch (err) {
    failure = firstLine(err);
  }
  const blocker = await detectBlocker(page, adapter, status());
  if (blocker) return blocker;
  if (failure) return { kind: "unexpected", detail: `the form did not appear: ${failure}` };
  if (!(await readForm(page)).length) return { kind: "unexpected", detail: "no form fields found" };
  return undefined;
}

async function readFields(page: Page, adapter: AtsAdapter): Promise<FormField[]> {
  const fields = await readForm(page);
  return fields.map((field) => {
    const profileKey = adapter.profileKeyFor(field);
    return profileKey ? { ...field, profileKey } : field;
  });
}

async function fillField(page: Page, adapter: AtsAdapter, { field, value }: FieldFill): Promise<FillResult> {
  // The page can navigate at any time, and nothing personal may be typed into another site.
  const offSite = offSiteBlocker(page.url(), adapter.hosts);
  if (offSite) return failed(offSite.detail);
  try {
    return await fillByKind(page, field, value, adapter.suggestions?.(page, field));
  } catch (err) {
    // Playwright's message goes on to list the call, value included, and the reason is printed.
    return failed(firstLine(err).replaceAll(value, "..."));
  }
}

function fillByKind(page: Page, field: FormField, value: string, suggestions?: Locator): Promise<FillResult> {
  const inputs = page.locator(`[data-jobhunt-key="${field.key}"]`);
  switch (field.kind) {
    case "select":
      return fillSelect(inputs, value);
    case "radio":
    case "checkboxes":
      return checkOption(inputs, field.options, value);
    case "checkbox":
      return check(inputs);
    case "combobox":
      return fillCombobox(page, inputs, value);
    case "file":
      return attachFile(page, inputs, value);
    default:
      return suggestions ? fillFromSuggestions(inputs, suggestions, value) : fillText(inputs, field.kind, value);
  }
}

async function fillText(input: Locator, kind: FormField["kind"], value: string): Promise<FillResult> {
  const comparable = (text: string) => (kind === "tel" ? text.replace(/\D/g, "") : text.replace(/\r\n?/g, "\n"));
  await input.fill(value);
  const holds = () => settles(async () => comparable(await input.inputValue()) === comparable(value));
  if (await holds()) {
    // Some pages only reject a value once the field loses focus.
    await input.blur();
    await sleep(POLL_MS);
    if (await holds()) return { ok: true };
  }
  // A value the page cut short or changed must not be sent when the field is optional and gets skipped.
  await input.fill("");
  return failed("the page changed the value");
}

async function fillFromSuggestions(input: Locator, suggestions: Locator, value: string): Promise<FillResult> {
  await input.fill(value);
  // fill() sends no key events, and some pages search on those.
  await input.press("End");
  const picked = await pickListedOption(async () => suggestions, value);
  await input.blur();
  await sleep(POLL_MS);
  if (picked && norm(await input.inputValue()) === picked) return { ok: true };
  await input.fill("");
  return failed(picked ? "the page did not keep the choice" : "no suggestion clearly matches");
}

async function fillSelect(select: Locator, value: string): Promise<FillResult> {
  const labels = await select.locator("option").evaluateAll((options) =>
    options.map((o) => (o instanceof HTMLOptionElement && o.value !== "" && !o.disabled ? o.label : "")),
  );
  const index = onlyIndexOf(labels, value);
  if (index === undefined) return failed("the list does not have exactly one such option");
  await select.selectOption({ index });
  const chosen = await settles(() => select.evaluate((el, i) => el instanceof HTMLSelectElement && el.selectedIndex === i, index));
  return chosen ? { ok: true } : failed("the page did not keep the choice");
}

async function checkOption(inputs: Locator, options: string[], value: string): Promise<FillResult> {
  const index = onlyIndexOf(options, value);
  // The reader stamps one input per option, so any other count means the page has changed since.
  if (index === undefined || (await inputs.count()) !== options.length) return failed("the options have changed or are not distinct");
  const input = inputs.nth(index);
  return (await input.evaluate((el) => el.matches("button"))) ? press(input) : check(input);
}

/** Chooses a toggle button. One already pressed is left alone, since a second click would clear the answer. */
async function press(button: Locator): Promise<FillResult> {
  const isPressed = async () => (await button.getAttribute("aria-pressed")) === "true";
  if (!(await isPressed())) await button.click();
  return (await settles(isPressed)) ? { ok: true } : failed("the option did not stay pressed");
}

async function check(input: Locator): Promise<FillResult> {
  const isChecked = () => settles(() => input.isChecked());
  // A styled radio or checkbox hides the real input, where a mouse click cannot reach it.
  await input.check({ timeout: SETTLE_TIMEOUT_MS }).catch(() => undefined);
  if (await isChecked()) return { ok: true };
  // Not a click on the label, which could hit a link to the privacy policy inside it.
  await input.evaluate((el) => el instanceof HTMLElement && el.click());
  return (await isChecked()) ? { ok: true } : failed("the option did not stay checked");
}

async function fillCombobox(page: Page, box: Locator, value: string): Promise<FillResult> {
  // Something drawn over the input can catch the click; typing opens the list as well.
  await box.click({ timeout: SETTLE_TIMEOUT_MS }).catch(() => box.focus());
  const typed = await box.evaluate((el) => (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && !el.readOnly);
  // In one go, not key by key: the PII guard does not recognise half a value in a suggestions request.
  if (typed) await box.fill(value);

  const picked = await pickListedOption(() => optionsOf(page, box), value);
  if (picked && (await settles(() => showsChoice(box, picked)))) return { ok: true };
  if (typed) await box.fill("");
  // Closes the list, which could cover the next field.
  await box.blur();
  return failed(picked ? "the page did not keep the choice" : "no listed option clearly matches");
}

/** Waits for one option that clearly fits, clicks it, and returns its text. */
async function pickListedOption(list: () => Promise<Locator>, value: string): Promise<string | undefined> {
  let previous = "";
  const deadline = Date.now() + OPTIONS_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const options = (await list()).filter({ visible: true });
    const labels = (await options.allInnerTexts()).map(norm);
    const wanted = pickClearOption([value], labels);
    const index = wanted === undefined ? undefined : onlyIndexOf(labels, wanted);
    // The list must hold still first: while it loads, a later option could fit better.
    if (wanted !== undefined && index !== undefined && previous === labels.join("\n")) {
      const option = options.nth(index);
      if (norm(await option.innerText()) === wanted) {
        await option.click();
        return wanted;
      }
    }
    previous = labels.join("\n");
    await sleep(POLL_MS);
  }
  return undefined;
}

/** The options of this combobox's own list, or every option on the page when it does not name its list. */
async function optionsOf(page: Page, box: Locator): Promise<Locator> {
  const listId = await box.evaluate((el) => {
    const host = el.closest("[role=combobox]") ?? el;
    const ids = [el, host].flatMap((e) => [e.getAttribute("aria-controls"), e.getAttribute("aria-owns")]);
    return ids.find((id) => id && document.getElementById(id));
  });
  const all = page.locator("[role=option]");
  return listId ? page.locator(`[id=${JSON.stringify(listId)}]`).locator(all) : all;
}

/** Whether the combobox shows `choice`: as its text, or as the text of an element drawn next to it. */
async function showsChoice(box: Locator, choice: string): Promise<boolean> {
  const shown = await box.evaluate((el) => {
    // The widest element around the combobox that holds no other field.
    let area = el;
    while (area.parentElement && area.parentElement.querySelectorAll("[data-jobhunt-key]").length <= 1) area = area.parentElement;
    const parts = [area, ...area.querySelectorAll("*")].filter((e) => !e.closest("label, legend, [role=listbox], [role=option]"));
    return [el instanceof HTMLInputElement ? el.value : "", ...parts.map((e) => e.textContent ?? "")];
  });
  return shown.some((text) => norm(text) === choice);
}

async function attachFile(page: Page, input: Locator, path: string): Promise<FillResult> {
  const quiet = trackNetwork(page);
  // Not read back: many forms upload the file at once and then empty or replace the input.
  await input.setInputFiles(path);
  // The upload can fill in other fields, and must be done with that before we do.
  await quiet();
  return { ok: true };
}

/** Starts counting requests; the function it returns waits until none has been open for half a second, or for 5 s. */
function trackNetwork(page: Page): () => Promise<void> {
  const open = new Set<unknown>();
  let lastChange = Date.now();
  const started = (request: unknown) => {
    open.add(request);
    lastChange = Date.now();
  };
  const ended = (request: unknown) => {
    open.delete(request);
    lastChange = Date.now();
  };
  page.on("request", started).on("requestfinished", ended).on("requestfailed", ended);

  return async () => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && (open.size > 0 || Date.now() - lastChange < 500)) await sleep(POLL_MS);
    page.off("request", started).off("requestfinished", ended).off("requestfailed", ended);
  };
}

async function submitForm(page: Page, adapter: AtsAdapter, status: number | undefined, timeoutMs: number): Promise<SubmitResult> {
  const button = adapter.submitButton(page);
  const blocker = await detectBlocker(page, adapter, status);
  if (blocker) return { kind: "blocked", blocker };
  if (await adapter.isConfirmed(page)) {
    return { kind: "blocked", blocker: { kind: "unexpected", detail: "the page already shows a confirmation" } };
  }
  const errorsBefore = new Set(await formErrors(page));
  try {
    // Checks that the button can be clicked without clicking it. Up to here nothing has been sent.
    await button.click({ trial: true });
  } catch (err) {
    return { kind: "blocked", blocker: { kind: "unexpected", detail: `the submit button cannot be clicked: ${firstLine(err)}` } };
  }
  const offSite = offSiteBlocker(page.url(), adapter.hosts);
  if (offSite) return { kind: "blocked", blocker: offSite };

  // From here on the application may have gone out, so a failure must not look like one that happened before.
  await button.click().catch(() => undefined);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await submitResult(page, adapter, errorsBefore).catch(() => undefined);
    if (result) return result;
    await sleep(POLL_MS);
  }
  return { kind: "unconfirmed" };
}

// Says what is wrong with a field. "Failed to submit, please try again" can also follow a lost reply to a sent application.
const FIELD_PROBLEM = /^invalid: |required|invalid|missing|must|blank|empty|not valid|too (long|large|short)|please (add|attach|check|choose|complete|correct|enter|fill|provide|select|upload)/i;

/**
 * Undefined while there is no clear answer, which ends as unconfirmed. "Not sent" is only claimed while the form is
 * still showing on the application site. Throws when the page navigates in the middle of a check.
 */
async function submitResult(page: Page, adapter: AtsAdapter, errorsBefore: Set<string>): Promise<SubmitResult | undefined> {
  const errors = (await formErrors(page)).filter((text) => !errorsBefore.has(text) && FIELD_PROBLEM.test(text));
  if (offSiteBlocker(page.url(), adapter.hosts)) return undefined;
  if (await adapter.isConfirmed(page)) return { kind: "confirmed" };
  if (!(await adapter.submitButton(page).filter({ visible: true }).count())) return undefined;
  const captcha = await captchaBlocker(page);
  if (captcha) return { kind: "blocked", blocker: captcha };
  return errors.length ? { kind: "rejected", errors } : undefined;
}

/** The validation messages showing on the page. */
function formErrors(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    // Alerts also announce progress ("Submitting..."), so only one that reads like an error counts.
    const problem = /required|invalid|error|missing|fail|unable|cannot|can.?t\b|could.?n.t|must|not valid|too (long|large|short)|please (add|attach|check|choose|complete|correct|enter|fill|provide|select|try|upload)/i;
    const errors = new Set<string>();
    for (const el of document.querySelectorAll<HTMLElement>("body *")) {
      if (!el.checkVisibility({ visibilityProperty: true })) continue;
      const isError = el.matches(".error");
      if (isError || el.matches("[role=alert]") || !el.childElementCount) {
        const text = (el.innerText ?? el.textContent ?? "").replace(/\s+/g, " ").trim();
        const counts = isError ? text !== "" : el.matches("[role=alert]") ? problem.test(text) : /\bis required\b/i.test(text);
        if (counts) errors.add(text);
      }
      // The browser itself refuses to send a form with such a field, and shows why in a bubble outside the page.
      if (el.matches("[aria-invalid=true], form:not([novalidate]) :user-invalid:not(fieldset)")) {
        const label = "labels" in el && el.labels instanceof NodeList ? el.labels[0]?.textContent : null;
        const name = label ?? el.getAttribute("aria-label") ?? (el.getAttribute("name") || el.id || "a field");
        errors.add(`invalid: ${name.replace(/\s+/g, " ").trim()}`);
      }
    }
    return [...errors];
  });
}

/** Polls until `check` holds; false when it still does not after a second. */
async function settles(check: () => Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  while (!(await check())) {
    if (Date.now() >= deadline) return false;
    await sleep(POLL_MS);
  }
  return true;
}

/** Position of the one option with this label; undefined when there is none, or several to choose from. */
function onlyIndexOf(options: string[], label: string): number | undefined {
  const normalised = options.map(norm);
  const index = normalised.indexOf(norm(label));
  return index >= 0 && index === normalised.lastIndexOf(norm(label)) ? index : undefined;
}

function failed(reason: string): FillResult {
  return { ok: false, reason };
}

function firstLine(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "";
}
