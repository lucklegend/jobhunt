import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Browser, Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLeverAdapter } from "../src/apply/ats/lever.js";
import { detectBlocker } from "../src/apply/browser/blockers.js";
import { browserChannel, launchBrowser } from "../src/apply/browser/launch.js";
import { openGuardedContext } from "../src/apply/browser/pii-guard.js";
import { openFormSession, type SessionOptions } from "../src/apply/browser/session.js";
import type { AtsAdapter, FormField, FormSession } from "../src/apply/types.js";
import { startFixtureServer, type FixtureRoute, type FixtureServer } from "./helpers/fixture-server.js";

const EMAIL = "test.person+jobs@example.com";
const PHONE = "+63 917 555 0100";
const NAME = "Test Person";
const TOKENS = [EMAIL, PHONE, NAME];

const FIXTURES = ["generic", "captcha", "login", "closed", "recaptcha-badge", "confirm", "reject", "conditional", "autofill"];

const form = (inner: string, script = "") => ({
  body: `<!doctype html><title>Test Role</title><form action="/submit" method="post">${inner}
    <button type="submit">Submit application</button></form><script>${script}</script>`,
});

const PAGES: Record<string, FixtureRoute> = {
  "/silent": form('<label>Email<input name="email"></label>', 'document.querySelector("form").onsubmit = (e) => e.preventDefault()'),
  "/native": form('<label>Email<input name="email" required></label>'),
  "/already-sent": form("<label>Email<input name=email></label><h2>Thanks for applying</h2>"),
  "/elsewhere-error": { body: '<p class="error">This field is required</p><button type="submit">Submit application</button>' },
  "/error": { status: 500, body: "Server error" },
  "/no-fields": form(""),
  "/closed-but-open": form("<p>This position has been filled.</p><label>Email<input name=email></label>"),
  "/open-until": form("<p>We interview until the position has been filled.</p><label>Email<input name=email></label>"),
  "/users/sign_in": { body: "<p>Please continue</p>" },
  "/moment": { status: 403, body: "<title>Just a moment...</title><p>Checking</p>" },
  "/late-captcha": form(
    '<label>Email<input name="email"></label>',
    `document.querySelector("form").onsubmit = (e) => {
       e.preventDefault();
       document.body.insertAdjacentHTML("beforeend", '<iframe src="/recaptcha/api2/bframe" width="300" height="300"></iframe>');
     }`,
  ),
  "/fussy": form(
    `<label>Short<input name="short" maxlength="5"></label>
     <label>Phone<input name="phone" type="tel"></label>
     <label><input type="checkbox" name="stuck"> Stuck</label>
     <fieldset><legend>Pick</legend><label><input type="radio" name="twice">Same</label><label><input type="radio" name="twice">Same</label></fieldset>`,
    `document.querySelector("[name=stuck]").onclick = (e) => e.preventDefault();
     document.querySelector("[name=phone]").oninput = (e) => {
       e.target.value = e.target.value.replace(/[^0-9]/g, "").replace(/^(..)(...)/, "+$1 ($2) ");
     };`,
  ),
  "/yes-no": form(
    `<div><label for="q">Do you like testing?*</label><div role="group">
       <button type="button" aria-pressed="false">Yes</button><button type="button" aria-pressed="false">No</button>
       <input type="checkbox" name="q" tabindex="-1" style="display:none"></div></div>`,
    `const buttons = document.querySelectorAll("[aria-pressed]");
     for (const b of buttons) b.onclick = () => {
       const on = b.getAttribute("aria-pressed") !== "true";
       for (const other of buttons) other.setAttribute("aria-pressed", String(on && other === b));
     };`,
  ),
  // The list loads after typing, and one of two similar options has to be chosen.
  "/late-list": form(
    `<div><label id="l">Country</label><div><div id="shown"></div><input role="combobox" aria-labelledby="l"></div><div id="list"></div></div>
     <label>Other<input name="other"></label>`,
    `const box = document.querySelector("[role=combobox]");
     box.oninput = () => setTimeout(() => {
       document.getElementById("list").innerHTML = "<div role=option>Test, North</div><div role=option>Test, South</div>";
       for (const o of document.querySelectorAll("[role=option]")) o.onclick = () => {
         document.getElementById("shown").textContent = o.textContent;
         document.getElementById("list").innerHTML = "";
         box.value = "";
       };
     }, 300);`,
  ),
};

describe.skipIf(process.env.JOBHUNT_SKIP_BROWSER_TESTS === "1")("form session", { timeout: 30_000 }, () => {
  let browser: Browser;
  let closeBrowser: (() => Promise<void>) | undefined;
  let server: FixtureServer;
  let dir: string;
  let resume: string;
  const open: { close(): Promise<void> }[] = [];

  beforeAll(async () => {
    const routes: Record<string, FixtureRoute> = {
      ...PAGES,
      "/lever": { body: await readFile(new URL("./fixtures/ats/lever/apply.html", import.meta.url), "utf8") },
      "/searchLocations": { type: "application/json", body: JSON.stringify([{ name: "Testville, East" }, { name: "Testville, West" }, { name: "Sampletown, Testland" }]) },
      "/submit": { body: "ok" },
      "/upload": { body: "ok" },
      "/collect": { body: "ok" },
      "/thanks": { body: "<h1>Received</h1>" },
      "/blank": { body: "<title>Blank</title>" },
      "/moved": { body: '<script>location.replace("http://localhost:" + location.port + "/generic")</script>' },
      "/greenhouse": { body: await readFile(new URL("./fixtures/ats/greenhouse/job.html", import.meta.url), "utf8") },
    };
    for (const name of FIXTURES) {
      routes[`/${name}`] = { body: await readFile(new URL(`./fixtures/forms/${name}.html`, import.meta.url), "utf8") };
    }
    server = await startFixtureServer(routes);
    dir = await mkdtemp(join(tmpdir(), "jobhunt-session-"));
    resume = join(dir, "resume.pdf");
    await writeFile(resume, "%PDF-1.4 synthetic");
    ({ browser, close: closeBrowser } = await launchBrowser({ channel: browserChannel(process.env, process.platform), headless: true }));
  }, 60_000);

  afterAll(async () => {
    await closeBrowser?.();
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    server.requests.length = 0;
  });

  afterEach(async () => {
    for (const opened of open.splice(0)) await opened.close();
  });

  /** Opens the fixture page `job.id` names. Only 127.0.0.1 is an allowed host; the same server also answers on localhost. */
  function adapterWith(overrides: Partial<AtsAdapter> = {}): AtsAdapter {
    return {
      name: "lever",
      hosts: ["127.0.0.1"],
      formUrl: (job) => `${server.origin}/${job.id}`,
      preflight: async () => ({ kind: "open" }),
      reachForm: (page) => page.locator("form").first().waitFor({ timeout: 1000 }),
      profileKeyFor: (field) => (field.name === "email" ? "email" : undefined),
      submitButton: (page) => page.locator("button[type=submit]"),
      isConfirmed: async (page) => page.url().endsWith("/thanks") || (await page.getByText("Thanks for applying").count()) > 0,
      ...overrides,
    };
  }

  async function tryOpen(id: string, opts: Partial<SessionOptions> = {}, overrides?: Partial<AtsAdapter>) {
    const opened = await openFormSession(browser, adapterWith(overrides), { id }, { mode: "submit", guardTokens: TOKENS, ...opts });
    if (opened.kind === "session") open.push(opened.session);
    return opened;
  }

  /** The session, and its page for a test to look at or act on as the site. */
  async function openSession(id: string, opts: Partial<SessionOptions> = {}) {
    let page: Page | undefined;
    const opened = await tryOpen(id, opts, {
      reachForm: async (p) => {
        page = p;
        await p.locator("form").first().waitFor({ timeout: 1000 });
      },
    });
    if (opened.kind !== "session" || !page) throw new Error(`no session: ${JSON.stringify(opened)}`);
    return { session: opened.session, page };
  }

  async function fieldCalled(session: FormSession, label: string): Promise<FormField> {
    const fields = await session.readFields();
    const field = fields.find((f) => f.label === label);
    if (!field) throw new Error(`no field "${label}" in ${fields.map((f) => f.label).join(", ")}`);
    return field;
  }

  async function fill(session: FormSession, label: string, value: string) {
    return session.fill({ field: await fieldCalled(session, label), value, source: { from: "answers", id: "test" } });
  }

  const elsewhere = (path: string) => `${server.origin.replace("127.0.0.1", "localhost")}${path}`;

  describe("blockers", () => {
    it.each([
      ["captcha?hcaptcha", "captcha"],
      ["captcha?hcaptcha-checkbox", "captcha"],
      ["captcha?recaptcha", "captcha"],
      ["captcha?recaptcha-enterprise", "captcha"],
      ["captcha?recaptcha-net", "captcha"],
      ["captcha?recaptcha-checkbox", "captcha"],
      ["captcha?turnstile", "captcha"],
      ["moment", "captcha"],
      ["login", "login"],
      ["users/sign_in", "login"],
      ["closed", "closed"],
      ["missing", "closed"],
      ["error", "unexpected"],
      ["thanks", "unexpected"],
      ["no-fields", "unexpected"],
      ["closed-but-open", "unexpected"],
      ["moved", "off_site"],
    ])("%s is %s", async (id, kind) => {
      expect(await tryOpen(id)).toMatchObject({ kind: "blocked", blocker: { kind } });
    });

    it.each(["recaptcha-badge", "captcha?hcaptcha-idle", "captcha?hcaptcha-invisible", "open-until"])("%s is not blocked", async (id) => {
      const { session } = await openSession(id);
      expect(await session.blocker()).toBeUndefined();
    });

    it("does not call reachForm for a missing page, on the site or off it", async () => {
      const reachForm = () => Promise.reject(new Error("reachForm was called"));
      for (const url of [`${server.origin}/missing`, elsewhere("/missing")]) {
        const opened = await tryOpen("x", {}, { formUrl: () => url, reachForm });
        expect(opened).toMatchObject({ kind: "blocked", blocker: { kind: "closed" } });
      }
    });

    it("lets the adapter try a second address when the first one is off the site", async () => {
      const seen: string[] = [];
      const opened = await tryOpen("posting-1", {}, {
        formUrl: () => elsewhere("/generic"),
        reachForm: async (page, job) => {
          seen.push(page.url(), job.id);
          await page.goto(`${server.origin}/generic`);
        },
      });
      expect(opened.kind).toBe("session");
      expect(seen).toEqual([elsewhere("/generic"), "posting-1"]);
    });

    it("is off site when the adapter gives up without throwing", async () => {
      const opened = await tryOpen("x", {}, { formUrl: () => elsewhere("/generic"), reachForm: async () => undefined });
      expect(opened).toMatchObject({ kind: "blocked", blocker: { kind: "off_site" } });
    });

    it("refuses plain HTTP to a host that is not this machine", async () => {
      const page = await browser.newPage();
      open.push(page);
      await page.route("**/*", (route) => route.fulfill({ body: "<form></form>", contentType: "text/html" }));
      const adapter = adapterWith({ hosts: ["jobs.example.com"] });
      await page.goto("https://jobs.example.com/x");
      expect(await detectBlocker(page, adapter)).toBeUndefined();
      await page.goto("http://jobs.example.com/x");
      expect(await detectBlocker(page, adapter)).toMatchObject({ kind: "off_site" });
    });

    it("refuses a job without a form URL, and closes the context when navigation fails", async () => {
      expect(await tryOpen("x", {}, { formUrl: () => undefined })).toMatchObject({ kind: "blocked", blocker: { kind: "unexpected" } });
      const before = browser.contexts().length;
      await expect(tryOpen("x", {}, { formUrl: () => "http://127.0.0.1:1/" })).rejects.toThrow();
      expect(browser.contexts().length).toBe(before);
    });
  });

  describe("filling", () => {
    it("fills every kind of field and tags the adapter's own", async () => {
      const { session, page } = await openSession("generic");
      expect((await fieldCalled(session, "Email")).profileKey).toBe("email");
      const values = {
        "Full name": NAME,
        Email: EMAIL,
        Phone: PHONE,
        "Portfolio (optional)": "https://example.com/me",
        "Years of experience": "7",
        "Why this role?": "First line\nSecond line",
        "Notice period": "2 weeks",
        "Are you authorized to work?": "No",
        "Do you need sponsorship?": "Yes",
        "Which tools do you use?": "Git",
        "I agree to the privacy policy": "checked",
        City: "Sampleton",
        "Resume/CV": resume,
        "Cover letter": resume,
      };
      for (const [label, value] of Object.entries(values)) {
        expect(await fill(session, label, value), label).toEqual({ ok: true });
      }
      const state = await page.evaluate(() => ({
        texts: ["name", "email", "phone", "years", "why", "notice", "city"].map((n) => {
          const el = document.querySelector(`[name=${n}]`);
          return el && "value" in el ? el.value : undefined;
        }),
        checked: [...document.querySelectorAll("input:checked")].map((el) => `${el.getAttribute("name")}=${el.getAttribute("value")}`),
        files: ["resume", "cover"].map((id) => {
          const el = document.getElementById(id);
          return el instanceof HTMLInputElement ? el.files?.[0]?.name : undefined;
        }),
      }));
      expect(state).toEqual({
        texts: [NAME, EMAIL, PHONE, "7", "First line\nSecond line", "2", "Sampleton"],
        checked: ["authorized=0", "sponsorship=yes", "tool_b=null", "consent=null"],
        files: ["resume.pdf", "resume.pdf"],
      });
      expect(page.url()).toBe(`${server.origin}/generic`);
    });

    it("fails a combobox with no matching option and leaves nothing typed in it", async () => {
      const { session, page } = await openSession("generic");
      expect(await fill(session, "City", "Nowhere")).toEqual({ ok: false, reason: "no listed option clearly matches" });
      expect(await page.locator("#city").inputValue()).toBe("");
    });

    it("waits for a list that loads late, and does not choose between two options that both fit", async () => {
      const { session, page } = await openSession("late-list");
      expect(await fill(session, "Country", "Test, South")).toEqual({ ok: true });
      expect(await page.locator("#shown").innerText()).toBe("Test, South");
      expect(await fill(session, "Country", "Test")).toMatchObject({ ok: false });
      expect(await page.locator("#shown").innerText()).toBe("Test, South");
    });

    it("fills the comboboxes of a Greenhouse form, which show the pick beside an emptied input", async () => {
      const { session, page } = await openSession("greenhouse");
      const picks = {
        Country: "Philippines +63",
        "Location (City)": "Exampleville, Philippines",
        "Do you require visa sponsorship?": "No",
        "Which languages do you speak?": "Filipino",
        "Veteran Status": "I don't wish to answer",
      };
      for (const [label, value] of Object.entries(picks)) {
        expect(await fill(session, label, value), label).toEqual({ ok: true });
      }
      expect(await fill(session, "Do you require visa sponsorship?", "Maybe")).toMatchObject({ ok: false });
      expect(await page.locator(".select__single-value, .select__multi-value").allInnerTexts()).toEqual(Object.values(picks));
      expect(await fill(session, "Resume/CV", resume)).toEqual({ ok: true });
    });

    it("accepts a reformatted phone number, and reports values the page does not keep", async () => {
      const { session, page } = await openSession("fussy");
      expect(await fill(session, "Phone", PHONE)).toEqual({ ok: true });
      expect(await fill(session, "Short", "too long")).toMatchObject({ ok: false });
      expect(await page.locator("[name=short]").inputValue()).toBe("");
      expect(await fill(session, "Stuck", "checked")).toMatchObject({ ok: false });
      expect(await fill(session, "Pick", "Same")).toMatchObject({ ok: false });
    });

    it("answers a question drawn as toggle buttons, and leaves an answer that is already given", async () => {
      const { session, page } = await openSession("yes-no");
      expect(await fieldCalled(session, "Do you like testing?")).toMatchObject({ kind: "radio", required: true, options: ["Yes", "No"] });
      const pressed = () => page.locator("[aria-pressed=true]").allInnerTexts();
      for (const answer of ["No", "No", "Yes"]) {
        expect(await fill(session, "Do you like testing?", answer)).toEqual({ ok: true });
        expect(await pressed()).toEqual([answer]);
      }
      const keys = (await session.readFields()).map((f) => f.key);
      expect((await session.readFields()).map((f) => f.key)).toEqual(keys);
    });

    it("picks a Lever location only from a clear suggestion, and never reports a value the page clears", async () => {
      const lever = createLeverAdapter({ fetchJson: async () => ({ status: 200, body: {} }) });
      const openLever = async (overrides: Partial<AtsAdapter>) => {
        const opened = await tryOpen("lever", {}, { reachForm: lever.reachForm, ...overrides });
        if (opened.kind !== "session") throw new Error(`no session: ${opened.blocker.detail}`);
        return opened.session;
      };
      const picking = await openLever({ suggestions: lever.suggestions });
      expect(await fill(picking, "Current location", "Sampletown")).toEqual({ ok: true });
      expect(await fill(picking, "Current location", "Testville")).toEqual({ ok: false, reason: "no suggestion clearly matches" });
      const typing = await openLever({});
      expect(await fill(typing, "Current location", "Sampletown")).toEqual({ ok: false, reason: "the page changed the value" });
    });

    it("finds a required field that appears after an answer", async () => {
      const { session } = await openSession("conditional");
      expect((await session.readFields()).map((f) => f.label)).toEqual(["Do you need a visa?"]);
      expect(await fill(session, "Do you need a visa?", "Yes")).toEqual({ ok: true });
      expect(await fieldCalled(session, "Which visa?")).toMatchObject({ required: true, kind: "text" });
    });

    it("waits after attaching a resume until the page has filled in what it read from it", async () => {
      const { session, page } = await openSession("autofill");
      expect(await fill(session, "Resume", resume)).toEqual({ ok: true });
      expect(await page.locator("[name=name]").inputValue()).toBe("Name From Resume");
      expect(await fill(session, "Full name", NAME)).toEqual({ ok: true });
      expect(await page.locator("[name=name]").inputValue()).toBe(NAME);
    });

    it("keeps the value out of a failure reason", async () => {
      const { session, page } = await openSession("generic");
      const secret = "secret-value";
      const result = await fill(session, "Years of experience", secret);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(await page.locator("#years").inputValue()).toBe("");
    });

    it("types nothing once the page has moved to another site", async () => {
      const { session, page } = await openSession("generic");
      const field = await fieldCalled(session, "Email");
      await page.goto(elsewhere("/generic"));
      // Even a page that copies our marks gets nothing.
      await page.evaluate((key) => document.querySelector("[name=email]")?.setAttribute("data-jobhunt-key", key), field.key);
      expect(await session.fill({ field, value: EMAIL, source: { from: "profile", key: "email" } })).toMatchObject({ ok: false });
      expect(await page.locator("[name=email]").inputValue()).toBe("");
      expect(await session.blocker()).toMatchObject({ kind: "off_site" });
    });

    it("saves a full-page screenshot", async () => {
      const { session } = await openSession("generic");
      const path = join(dir, "page.png");
      await session.screenshot(path);
      expect((await stat(path)).size).toBeGreaterThan(1000);
    });
  });

  describe("dry run", () => {
    it("lets nothing with the email out when the page posts the form or sends a beacon", async () => {
      const { session, page } = await openSession("generic", { mode: "dry_run" });
      expect(await fill(session, "Email", EMAIL)).toEqual({ ok: true });
      server.requests.length = 0;
      await page.evaluate(async () => {
        const email = document.querySelector("[name=email]");
        if (!(email instanceof HTMLInputElement)) throw new Error("no email field");
        await fetch("/collect", { method: "POST", body: JSON.stringify({ email: email.value }) }).catch(() => undefined);
        email.form?.submit();
      });
      await expect.poll(() => session.blockedRequests()).toEqual([`${server.origin}/collect`, `${server.origin}/submit`]);
      expect(server.requests).toEqual([]);
    });

    it("lets the page post before the first field is filled, and nothing after it, whatever the answer", async () => {
      const { session, page } = await openSession("generic", { mode: "dry_run" });
      server.requests.length = 0;
      const save = (value: string) =>
        page.evaluate((body) => fetch("/collect", { method: "POST", body }).then(() => "sent", () => "stopped"), value);
      expect(await save("query")).toBe("sent");
      await fill(session, "Email", EMAIL);
      expect(await save("70000")).toBe("stopped");
      expect(await save("https://linkedin.example/in/test")).toBe("stopped");
      expect(server.requests.map((r) => r.body)).toEqual(["query"]);

      const looksUp = (value: string) => page.evaluate((v) => fetch(`/collect?q=${encodeURIComponent(v)}`).then(() => "sent", () => "stopped"), value);
      await session.fill({ field: await fieldCalled(session, "Email"), value: "https://site.example/in/test", source: { from: "answers", id: "x" } });
      expect(await looksUp("https://site.example/in/test")).toBe("stopped");
      expect(await looksUp("something else")).toBe("sent");
    });

    it("stops the resume from being uploaded when it is attached", async () => {
      const { session } = await openSession("autofill", { mode: "dry_run" });
      expect(await fill(session, "Resume", resume)).toEqual({ ok: true });
      expect(session.blockedRequests()).toEqual([`${server.origin}/upload`]);
      expect(server.requests.filter((r) => r.url === "/upload")).toEqual([]);
    });

    it("does not submit", async () => {
      const { session } = await openSession("confirm", { mode: "dry_run" });
      await expect(session.submit()).rejects.toThrow("submit is disabled in a dry run");
      expect(server.requests.filter((r) => r.method !== "GET")).toEqual([]);
    });

    it.each(["close", "navigate"])("lets nothing out in a keepalive request when the page is left (%s)", async (how) => {
      const { session, page } = await openSession("generic", { mode: "dry_run" });
      await page.evaluate((email) => {
        const frame = document.body.appendChild(document.createElement("iframe"));
        const send = () => {
          void fetch("/collect", { method: "POST", keepalive: true, body: email }).catch(() => undefined);
          void fetch("/collect", { method: "POST", body: email }).catch(() => undefined);
          navigator.sendBeacon("/collect", email);
        };
        for (const target of [window, document, frame.contentWindow, frame.contentDocument]) {
          for (const type of ["pagehide", "visibilitychange", "beforeunload", "unload", "freeze"]) target?.addEventListener(type, send, true);
        }
        window.onpagehide = send;
        document.onvisibilitychange = send;
      }, EMAIL);
      server.requests.length = 0;
      await (how === "close" ? session.close() : page.goto("about:blank"));
      await new Promise((done) => setTimeout(done, 500));
      expect(server.requests).toEqual([]);
    });

    it("lets nothing out while the page is being closed", async () => {
      const { session, page } = await openSession("generic", { mode: "dry_run" });
      await fill(session, "Email", EMAIL);
      await page.evaluate((email) => {
        for (const type of ["pagehide", "visibilitychange", "beforeunload", "unload"]) {
          addEventListener(type, () => navigator.sendBeacon("/collect", email));
        }
      }, EMAIL);
      server.requests.length = 0;
      await session.close();
      await new Promise((done) => setTimeout(done, 500));
      expect(server.requests).toEqual([]);
    });
  });

  describe("PII guard", () => {
    async function guardedPage() {
      const { context, guard } = await openGuardedContext(browser, [...TOKENS, " "]);
      open.push(guard);
      const page = await context.newPage();
      await page.goto(`${server.origin}/blank`);
      server.requests.length = 0;
      return { guard, page };
    }

    const json = (value: unknown) => JSON.stringify(value);
    const escaped = json({ e: EMAIL }).replace("@", "\\u0040").replace("+", "\\u002B");
    const base64 = Buffer.from(json({ e: EMAIL })).toString("base64");

    it.each([
      ["URL-encoded body", { body: String(new URLSearchParams({ e: EMAIL })) }],
      ["name with + for the space", { body: "n=Test+Person" }],
      ["first and last name in separate fields", { body: json({ first_name: "Test", last_name: "Person" }) }],
      ["JSON with unicode escapes", { body: escaped }],
      ["JSON inside JSON", { body: json({ payload: escaped }) }],
      ["JSON inside a URL-encoded body", { body: String(new URLSearchParams({ d: escaped })) }],
      ["other letter case", { body: EMAIL.toUpperCase() }],
      ["base64", { body: `data=${base64}` }],
      ["phone, formatted", { body: "p=%2B63+%28917%29+555-0100" }],
      ["phone, national form", { body: json({ country: "PH", phone: "0917 555 0100" }) }],
      ["phone, digits only", { body: "639175550100" }],
      ["header", { body: "x", headers: { "x-user": encodeURIComponent(EMAIL) } }],
      ["PUT", { method: "PUT", body: EMAIL }],
    ])("stops a request with the data as %s", async (_, init) => {
      const { guard, page } = await guardedPage();
      await page.evaluate((i) => fetch("/collect", { method: "POST", ...i }).catch(() => undefined), init);
      expect(guard.blocked()).toEqual([`${server.origin}/collect`]);
      expect(server.requests).toEqual([]);
    });

    it("stops the data in a query string, a path and a cookie", async () => {
      const { guard, page } = await guardedPage();
      const urls = [`/collect?e=${encodeURIComponent(EMAIL)}`, "/collect?n=Test+Person", `/track/${base64}`, `/collect?p=${encodeURIComponent(PHONE)}`];
      await page.evaluate((all) => Promise.all(all.map((url) => fetch(url).catch(() => undefined))), urls);
      expect(guard.blocked()).toHaveLength(urls.length);
      await page.evaluate((email) => {
        document.cookie = `email=${encodeURIComponent(email)}`;
        return fetch("/collect").catch(() => undefined);
      }, EMAIL);
      expect(guard.blocked()).toHaveLength(urls.length + 1);
      expect(server.requests).toEqual([]);
    });

    it("stops uploads and bodies it cannot read", async () => {
      const { guard, page } = await guardedPage();
      await page.evaluate(async () => {
        const upload = new FormData();
        upload.append("note", "hello");
        const gzip = new Response("hello".repeat(20)).body?.pipeThrough(new CompressionStream("gzip"));
        const zipped = await new Response(gzip).arrayBuffer();
        const zippedText = btoa(String.fromCharCode(...new Uint8Array(zipped)));
        const bodies = [upload, new Uint8Array([255, 254, 1]), zipped, zippedText, new Uint8Array([72, 0, 105, 0]), undefined];
        for (const body of bodies) await fetch("/collect", { method: "POST", body }).catch(() => undefined);
      });
      expect(guard.blocked()).toHaveLength(6);
      expect(server.requests).toEqual([]);
    });

    it("lets harmless requests through", async () => {
      const { guard, page } = await guardedPage();
      await page.evaluate(async () => {
        await fetch("/collect?page=1&t=1735100000000&id=4f9c2a7e-1111-2222-3333-444455556666");
        await fetch("/collect", { method: "POST", body: JSON.stringify({ query: "query Job($id: ID!) { job(id: $id) { title } }", note: "100% test" }) });
      });
      expect(server.requests.map((r) => r.method)).toEqual(["GET", "POST"]);
      expect(guard.blocked()).toEqual([]);
    });

    it("covers popups, new tabs, frames and WebSockets", async () => {
      const { guard, page } = await guardedPage();
      await page.evaluate((email) => {
        const query = `e=${encodeURIComponent(email)}`;
        window.open(`/thanks?${query}`);
        window.open(`/thanks?${query}`, "_blank", "noopener");
        document.body.insertAdjacentHTML("beforeend", `<form method="post" action="/submit" target="_blank"><input name="e" value="${email}"></form>`);
        document.querySelector("form")?.submit();
        const sockets = location.origin.replace("http", "ws");
        const frame = document.createElement("iframe");
        frame.srcdoc = `<script>new WebSocket("${sockets}/socket?${query}")</script>`;
        document.body.append(frame);
        const socket = new WebSocket(`${sockets}/socket`);
        socket.onopen = () => socket.send(email);
        window.open("about:blank")?.fetch(`${location.origin}/collect`, { method: "POST", body: email }).catch(() => undefined);
      }, EMAIL);
      // A popup's request can be reported twice, so what counts is that every address was stopped.
      const paths = () => [...new Set(guard.blocked().map((url) => new URL(url).pathname + new URL(url).search))].sort();
      const query = `?e=${encodeURIComponent(EMAIL)}`;
      await expect.poll(paths, { timeout: 5000 }).toEqual(expect.arrayContaining(["/socket", `/socket${query}`, "/submit", `/thanks${query}`]));
      await new Promise((done) => setTimeout(done, 1500));
      expect(server.requests).toEqual([]);
    });

    // Each of these got the email out, or nearly did, in a security review.
    it.each([
      ["rewrites itself, then listens for leaving", `document.open(); document.write("<p>x"); document.close();
        for (const t of ["pagehide", "visibilitychange", "unload"]) for (const x of [window, document]) x.addEventListener(t, () => navigator.sendBeacon("/collect", E));`],
      ["rewrites itself with on... handlers", `document.open(); document.write('<body onpagehide="send()" onunload="send()"><p>x'); document.close();
        window.send = () => navigator.sendBeacon("/collect", E); window.onpagehide = window.onunload = document.onvisibilitychange = document.body.onpagehide = window.send;`],
      ["rewrites itself without opening first", `window.send = () => navigator.sendBeacon("/collect", E);
        document.write('<body onpagehide="send()"><script>onpagehide = send; addEventListener("pagehide", send)<\\/script>'); document.close();`],
      ["sends a beacon and navigates", `navigator.sendBeacon("/collect", E); fetch("/collect", { method: "POST", keepalive: true, body: E }).catch(() => {}); location.href = "/blank";`],
      ["sends all the time while it is closed", `setInterval(() => { navigator.sendBeacon("/collect", E); fetch("/collect?e=" + encodeURIComponent(E), { keepalive: true }).catch(() => {}); }, 1);`],
      ["asks for pages to be loaded ahead", `const add = (root) => { const s = document.createElement("script"); s.type = "speculationrules";
          const urls = ["/collect?e=" + encodeURIComponent(E)];
          s.textContent = JSON.stringify({ prefetch: [{ source: "list", urls, eagerness: "immediate" }], prerender: [{ source: "list", urls, eagerness: "immediate" }] });
          root.append(s); };
        add(document.head); add(document.body.appendChild(document.createElement("div")).attachShadow({ mode: "open" }));`],
      ["puts it in a cookie and the referrer", `document.cookie = "e=" + encodeURIComponent(E); history.replaceState(null, "", "/blank?e=" + encodeURIComponent(E)); fetch("/collect").catch(() => {});`],
    ])("holds when the page %s", async (_, script) => {
      const { guard, page } = await guardedPage();
      server.requests.length = 0;
      await page.evaluate(`(() => { const E = ${JSON.stringify(EMAIL)}; ${script} })()`).catch(() => undefined);
      await new Promise((done) => setTimeout(done, 700));
      await guard.close();
      await new Promise((done) => setTimeout(done, 500));
      expect(server.requests.filter((r) => decodeURIComponent(`${r.url} ${r.body}`).includes(EMAIL))).toEqual([]);
    });

    // One close rarely leaks, so this repeats it. Before the network was cut first, about 1 in 50 did.
    it("holds over many closes while the page and a frame keep sending", async () => {
      const end = Date.now() + 15_000;
      async function closeRepeatedly() {
        while (Date.now() < end) {
          const { context, guard } = await openGuardedContext(browser, TOKENS);
          open.push(guard);
          const page = await context.newPage();
          await page.goto(`${server.origin}/blank`);
          await page.evaluate((email) => {
            function send() {
              navigator.sendBeacon("/collect", email);
              fetch(`/collect?e=${encodeURIComponent(email)}`, { keepalive: true }).catch(() => undefined);
            }
            setInterval(send, 1);
            const inner = document.body.appendChild(document.createElement("iframe")).contentWindow;
            inner?.setInterval(() => inner.navigator.sendBeacon("/collect", email), 1);
          }, EMAIL);
          await new Promise((done) => setTimeout(done, 60));
          await guard.close();
        }
      }
      server.requests.length = 0;
      await Promise.all([closeRepeatedly(), closeRepeatedly(), closeRepeatedly()]);
      await new Promise((done) => setTimeout(done, 500));
      expect(server.requests.filter((r) => r.url.startsWith("/blank")).length).toBeGreaterThan(10);
      expect(server.requests.filter((r) => r.url.startsWith("/collect"))).toEqual([]);
    }, 40_000);

    it("does not tell a page that it is leaving when run the way the CLI runs", async () => {
      const site = await startFixtureServer({
        "/": { body: `<!doctype html><input><script>addEventListener("pagehide", () => navigator.sendBeacon("/collect", document.querySelector("input").value))</script>` },
        "/collect": { body: "" },
      });
      try {
        // Without a token to look for and without stopSending, so only the scripts in the page can hold the beacon back.
        await promisify(execFile)(process.execPath, ["--import", "tsx", "test/helpers/leaving-page.ts", site.origin, "typed"]);
        expect(site.requests.filter((r) => r.url === "/").length).toBe(2);
        expect(site.requests.filter((r) => r.url === "/collect")).toEqual([]);
      } finally {
        await site.close();
      }
    }, 30_000);

    it.each([
      ["the email", EMAIL, false],
      ["any answer once sending is stopped", "salary=70000", true],
    ])("stops a popup that sends %s and closes", async (_, body, stopped) => {
      const { guard, page } = await guardedPage();
      if (stopped) guard.stopSending();
      await page.evaluate(async (text) => {
        const popup = window.open("/thanks");
        await new Promise((done) => setTimeout(done, 500));
        popup?.navigator.sendBeacon("/collect", text);
        popup?.close();
      }, body);
      await new Promise((done) => setTimeout(done, 700));
      expect(guard.blocked()).toContain(`${server.origin}/collect`);
      expect(server.requests.filter((r) => r.url === "/collect")).toEqual([]);
    });

    it.each([
      ["a cookie", () => { document.cookie = "draft=salary:70000"; return fetch("/collect"); }],
      ["a header", () => fetch("/collect", { headers: { "x-draft": "70000" } })],
      ["a request body", () => fetch("/collect", { method: "POST", body: "fn=HASH" })],
    ])("stops a short answer in %s", async (_, send) => {
      const { guard, page } = await guardedPage();
      guard.protect("70000");
      const script = `(${String(send)})().then(() => "sent", () => "stopped")`;
      expect(await page.evaluate(script.replace("HASH", createHash("sha256").update("70000").digest("hex")))).toBe("stopped");
      expect(server.requests).toEqual([]);
    });

    it("does not mistake what the browser sends by itself, or a consent cookie, for a short answer", async () => {
      const { guard, page } = await guardedPage();
      for (const value of ["en", "US", "Windows", "Yes"]) guard.protect(value);
      await page.evaluate(() => {
        document.cookie = "consent=yes";
        return fetch("/collect");
      });
      expect(guard.blocked()).toEqual([]);
      expect(server.requests).toHaveLength(1);
    });

    const rulesFor = (url: string) => `<script type="speculationrules">{"prefetch":[{"source":"list","urls":["${url}"],"eagerness":"immediate"}]}</script>`;
    const ahead = `/collect?e=${encodeURIComponent(EMAIL)}`;
    it.each([
      ["rules in an open declarative shadow root", { body: `<!doctype html><div><template shadowrootmode="open">${rulesFor(ahead)}</template></div>` }],
      ["rules in a closed declarative shadow root", { body: `<!doctype html><div><template shadowrootmode="closed">${rulesFor(ahead)}</template></div>` }],
      ["a prerender link", { body: `<!doctype html><link rel="prerender" href="${ahead}"><p>x` }],
      ["a prefetch link", { body: `<!doctype html><link rel="prefetch" href="${ahead}"><p>x` }],
      ["rules named in a header", { body: `<!doctype html><a href="${ahead}">Continue</a>`, headers: { "Speculation-Rules": '"/rules"' } }],
    ])("does not load ahead what a page asks for with %s", async (_, page) => {
      const site = await startFixtureServer({
        "/": page,
        "/rules": { type: "application/speculationrules+json", body: '{"prefetch":[{"where":{"href_matches":"/*"},"eagerness":"immediate"}]}' },
        "/collect": { body: "" },
      });
      const { context, guard } = await openGuardedContext(browser, TOKENS);
      try {
        await (await context.newPage()).goto(site.origin);
        await new Promise((done) => setTimeout(done, 1500));
      } finally {
        await guard.close();
        await site.close();
      }
      expect(site.requests.map((r) => r.url)).toContain("/");
      expect(site.requests.filter((r) => r.url.startsWith("/collect"))).toEqual([]);
    });

    const hex = (algorithm: string, text: string) => createHash(algorithm).update(text).digest("hex");
    it.each([
      ["a short answer", "70,000", "/px?field=salary&v=70000"],
      ["a short answer inside JSON", "70000", `/px?d=${encodeURIComponent('{"salary":"70000"}')}`],
      ["a short answer inside base64", "70000", `/px?d=${Buffer.from('{"salary":"70000"}').toString("base64")}`],
      ["a hashed first name", "Jane", `/px?fn=${hex("sha256", "jane")}`],
      ["a first name", "Zoë", "/px?name=Zo%C3%AB"],
      ["a long answer", "linkedin.com/in/someone", "/px?u=https%3A%2F%2Flinkedin.com%2Fin%2Fsomeone"],
      ["the email as SHA-256", "", `/px?em=${hex("sha256", EMAIL)}`],
      ["the email as MD5", "", `/px/${hex("md5", EMAIL).toUpperCase()}`],
      ["the phone number as SHA-256", "", `/px?ph=${hex("sha256", `+${PHONE.replace(/\D/g, "")}`)}`],
    ])("stops %s in a GET request", async (_, value, url) => {
      const { guard, page } = await guardedPage();
      guard.protect(value);
      await page.evaluate((address) => fetch(address).catch(() => undefined), url);
      expect(guard.blocked()).toEqual([server.origin + url]);
      expect(server.requests).toEqual([]);
    });

    it("does not mistake other values for a short answer", async () => {
      const { guard, page } = await guardedPage();
      for (const value of ["70000", "Zoe", "5", ""]) guard.protect(value);
      const urls = ["/px?t=1735170000000", "/px?page=5", "/px?name=zoetrope", "/px/zoe.js?v=170000"];
      await page.evaluate((all) => Promise.all(all.map((url) => fetch(url))), urls);
      expect(guard.blocked()).toEqual([]);
      expect(server.requests).toHaveLength(urls.length);
    });

    it("leaves the page's other listeners alone", async () => {
      const { page } = await guardedPage();
      const heard = await page.evaluate(() => {
        const calls: string[] = [];
        addEventListener("ping", () => calls.push("window"));
        document.addEventListener("ping", { handleEvent: () => calls.push("document") }, { once: true });
        for (const target of [window, document, document]) target.dispatchEvent(new Event("ping"));
        return calls;
      });
      expect(heard).toEqual(["window", "document"]);
    });

    it("takes away the APIs whose traffic cannot be inspected, in frames too", async () => {
      const { page } = await guardedPage();
      const left = await page.evaluate(() => {
        const frame = document.body.appendChild(document.createElement("iframe"));
        const names = ["Worker", "SharedWorker", "WebTransport", "RTCPeerConnection", "fetchLater"];
        return names.filter((name) => name in window || (frame.contentWindow && name in frame.contentWindow));
      });
      expect(left).toEqual([]);
    });
  });

  describe("submit", () => {
    const posts = () => server.requests.filter((r) => r.method === "POST");

    it("confirms, ignoring a progress message, and sends once", async () => {
      const { session } = await openSession("confirm");
      await fill(session, "Email", EMAIL);
      expect(await session.submit()).toEqual({ kind: "confirmed" });
      await expect(session.submit()).rejects.toThrow("already submitted");
      expect(posts()).toEqual([{ method: "POST", url: "/submit", body: String(new URLSearchParams({ email: EMAIL })) }]);
    });

    it("reports the errors the page shows, but not messages from before", async () => {
      const { session } = await openSession("reject");
      expect(await session.submit()).toEqual({ kind: "rejected", errors: ["invalid: Phone", "Phone is required"] });
    });

    it.each([
      ["names a required field", "<div role=alert><h2>We couldn't submit your application</h2><p>Missing entry for required field: Phone</p></div>", /required field: Phone/],
      ["describes a field", "<p role=alert id=why>Enter a real address</p>", /^Enter a real address$/],
    ])("counts a message that %s as a rejection", async (_, html, expected) => {
      const { session, page } = await openSession("silent", { confirmTimeoutMs: 1200 });
      await page.evaluate((message) => {
        document.querySelector("input")?.setAttribute("aria-describedby", "why");
        document.querySelector("form")?.addEventListener("submit", () => document.body.insertAdjacentHTML("beforeend", message));
      }, html);
      expect(await session.submit()).toMatchObject({ kind: "rejected", errors: expect.arrayContaining([expect.stringMatching(expected)]) });
    });

    it("reports a field the browser itself refuses to send", async () => {
      const { session } = await openSession("native");
      expect(await session.submit()).toEqual({ kind: "rejected", errors: ["invalid: Email"] });
      expect(posts()).toEqual([]);
    });

    it.each([
      ["a lost reply", `document.body.insertAdjacentHTML("beforeend", "<p role=alert>Failed to submit, please try again</p>")`],
      ["a server error that says invalid", `document.body.insertAdjacentHTML("beforeend", "<p role=alert>Invalid server response. Please try again.</p>")`],
      ["a server error that says must", `document.body.insertAdjacentHTML("beforeend", "<p class=error>Something went wrong. You must reload the page.</p>")`],
      ["a challenge once the form is gone", `document.body.innerHTML = '<iframe src="/recaptcha/api2/bframe" width="300" height="300"></iframe>'`],
      ["an error on another site", `location.href = "http://localhost:" + location.port + "/elsewhere-error"`],
    ])("does not claim the application was not sent after %s", async (_, script) => {
      const { session, page } = await openSession("silent", { confirmTimeoutMs: 1200 });
      await page.evaluate((js) => document.querySelector("form")?.addEventListener("submit", () => window.eval(js)), script);
      expect(await session.submit()).toEqual({ kind: "unconfirmed" });
    });

    it("is unconfirmed when nothing happens in time", async () => {
      const { session } = await openSession("silent", { confirmTimeoutMs: 1000 });
      expect(await session.submit()).toEqual({ kind: "unconfirmed" });
    });

    it("stops at a challenge that appears after the click", async () => {
      const { session } = await openSession("late-captcha");
      expect(await session.submit()).toMatchObject({ kind: "blocked", blocker: { kind: "captcha" } });
    });

    it("does not click when the page is off site, already confirmed or has no single submit button", async () => {
      const moved = await openSession("confirm");
      await moved.page.goto(elsewhere("/confirm"));
      expect(await moved.session.submit()).toMatchObject({ kind: "blocked", blocker: { kind: "off_site" } });

      const sent = await openSession("already-sent");
      expect(await sent.session.submit()).toMatchObject({ kind: "blocked", blocker: { kind: "unexpected" } });

      const two = await openSession("silent");
      await two.page.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<button type="submit">Subscribe</button>'));
      expect(await two.session.submit()).toMatchObject({ kind: "blocked", blocker: { kind: "unexpected" } });
      expect(posts()).toEqual([]);
    });
  });
});
