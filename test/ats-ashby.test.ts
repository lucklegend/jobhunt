import { readFile } from "node:fs/promises";
import type { Browser, Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAshbyAdapter } from "../src/apply/ats/ashby.js";
import { browserChannel, launchBrowser } from "../src/apply/browser/launch.js";
import { readForm } from "../src/apply/browser/read-form.js";
import { startFixtureServer, type FixtureServer } from "./helpers/fixture-server.js";

const POSTING = "00000000-0000-4000-8000-00000000000a";
const JOB = { id: `acme:${POSTING}` };
const UNSAFE_IDS = [
  "ac/me:1", "acme", "acme:", ":1", "", "acme:1/2", "acme:1:2", "acme:1?x=1", "acme:1#x", "acme:..", "acme:1\n",
  "..:1", ".:1", "ac me:1", "ac%2fme:1", "ac\\me:1", "evil.test@acme:1", `${"a".repeat(101)}:1`, `acme:${"1".repeat(65)}`,
];

describe("ashby adapter", () => {
  it("builds the form URL on Ashby's host", () => {
    const adapter = createAshbyAdapter();
    expect(adapter.formUrl(JOB)).toBe(`https://jobs.ashbyhq.com/acme/${POSTING}/application`);
    expect(adapter.formUrl({ id: "acme.test_co-1:abc" })).toBe("https://jobs.ashbyhq.com/acme.test_co-1/abc/application");
    expect(adapter.hosts).toEqual(["jobs.ashbyhq.com"]);
  });

  it.each(UNSAFE_IDS)("builds no URL for %j", (id) => {
    expect(createAshbyAdapter().formUrl({ id })).toBeUndefined();
  });

  it("allows only the host of an overridden form origin", () => {
    const adapter = createAshbyAdapter({ formOrigin: "http://127.0.0.1:1234" });
    expect(adapter.formUrl(JOB)).toBe(`http://127.0.0.1:1234/acme/${POSTING}/application`);
    expect(adapter.hosts).toEqual(["127.0.0.1"]);
  });

  it("leaves it to the page to say whether the job is open", async () => {
    expect(await createAshbyAdapter().preflight(JOB)).toEqual({ kind: "open" });
  });

  it.each([
    [{ name: "_systemfield_name", label: "Your legal name", kind: "text" }, "fullName"],
    [{ name: POSTING, label: " Phone ", kind: "tel" }, "phone"],
    [{ label: "Resume", kind: "file" }, "resume"],
    [{ label: "Resume", kind: "textarea" }, undefined],
    [{ label: "Name", kind: "file" }, undefined],
    [{ name: POSTING, label: "Referrer name", kind: "text" }, undefined],
    [{ name: "constructor", label: "constructor", kind: "text" }, undefined],
  ] as const)("tags %j as %s", (field, key) => {
    expect(createAshbyAdapter().profileKeyFor(field)).toBe(key);
  });
});

describe.skipIf(process.env.JOBHUNT_SKIP_BROWSER_TESTS === "1")("ashby adapter on a page", () => {
  let browser: Browser | undefined;
  let closeBrowser: (() => Promise<void>) | undefined;
  let server: FixtureServer;
  let page: Page;

  beforeAll(async () => {
    const [application, success] = await Promise.all(
      ["application.html", "success.html"].map((name) => readFile(new URL(`./fixtures/ats/ashby/${name}`, import.meta.url), "utf8")),
    );
    if (!application || !success) throw new Error("an Ashby fixture is empty");
    server = await startFixtureServer({
      [`/acme/${POSTING}/application`]: { body: application },
      "/upload": { body: "" },
      "/submit": { body: success },
    });
    ({ browser, close: closeBrowser } = await launchBrowser({ channel: browserChannel(process.env, process.platform), headless: true }));
  }, 60_000);

  afterAll(async () => {
    await closeBrowser?.();
    await server.close();
  }, 60_000);

  beforeEach(async () => {
    if (!browser) throw new Error("the browser did not start");
    page = await browser.newPage();
  });

  afterEach(() => page.close());

  async function openForm() {
    const adapter = createAshbyAdapter({ formOrigin: server.origin });
    await page.goto(adapter.formUrl(JOB) ?? "");
    expect(await readForm(page)).toEqual([]);
    await adapter.reachForm(page, JOB);
    return adapter;
  }

  it("waits for the form to be drawn, then tags the standard fields only", async () => {
    const adapter = await openForm();
    const fields = await readForm(page);
    expect(fields.map((f) => [f.label, f.kind, f.required, adapter.profileKeyFor(f)])).toEqual([
      // The "Autofill from resume" upload has no label of its own, so it reads as the tabs above it.
      ["Overview Application", "file", false, undefined],
      ["Name", "text", true, "fullName"],
      ["Email", "email", true, "email"],
      ["Resume", "file", true, "resume"],
      ["Phone", "tel", false, "phone"],
      ["Location", "combobox", false, "location"],
      ["Do you like testing?", "radio", true, undefined],
      ["Why this role?", "textarea", false, undefined],
      ["Where did you hear about us?", "radio", false, undefined],
    ]);
  });

  it("still finds the form when a survey adds a second container", async () => {
    const adapter = await openForm();
    await page.locator(".ashby-application-form-container").evaluate((el) => el.after(el.cloneNode(true)));
    await adapter.reachForm(page, JOB);
  });

  it("confirms only once the success panel replaces the form", async () => {
    const adapter = await openForm();
    const button = adapter.submitButton(page);
    expect(await button.innerText()).toBe("Submit Application");

    // A posting can use the confirmation's words itself.
    await page.locator("h1").evaluate((h) => h.append(" (application submitted, thank you for applying)"));
    expect(await adapter.isConfirmed(page)).toBe(false);

    // Required fields are empty, so the page refuses.
    await button.click();
    await page.getByRole("alert").waitFor();
    expect(await adapter.isConfirmed(page)).toBe(false);

    await page.locator("#_systemfield_resume").setInputFiles({ name: "resume.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-") });
    await expect.poll(() => page.locator("#_systemfield_name").inputValue()).toBe("Autofilled From Resume");
    await page.locator("#_systemfield_email").fill("test@example.com");
    await page.getByRole("button", { name: "No", exact: true }).click();
    await button.click();
    await page.getByRole("status").waitFor();
    expect(server.requests.filter((r) => r.method === "POST").map((r) => r.url)).toEqual(["/upload", "/submit"]);
    expect(await adapter.isConfirmed(page)).toBe(true);
  });

  it("finds the submit button by its text when the class is gone", async () => {
    const adapter = await openForm();
    await page.locator(".ashby-application-form-submit-button").evaluate((el) => el.removeAttribute("class"));
    expect(await adapter.submitButton(page).innerText()).toBe("Submit Application");
  });
});
