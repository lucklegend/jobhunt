import { readFile } from "node:fs/promises";
import type { Browser, Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createLeverAdapter } from "../src/apply/ats/lever.js";
import { browserChannel, launchBrowser } from "../src/apply/browser/launch.js";
import { readForm } from "../src/apply/browser/read-form.js";
import type { FetchJson } from "../src/apply/types.js";
import { startFixtureServer, type FixtureServer } from "./helpers/fixture-server.js";

const POSTING = "00000000-0000-4000-8000-00000000000a";
const JOB = { id: `acme:${POSTING}` };
const UNSAFE_IDS = [
  "ac/me:1", "acme", "acme:", ":1", "", "acme:1/2", "acme:1:2", "acme:1?x=1", "acme:1#x", "acme:..", "acme:1\n",
  "..:1", ".:1", "ac me:1", "ac%2fme:1", "ac\\me:1", "evil.test@acme:1", `${"a".repeat(101)}:1`, `acme:${"1".repeat(65)}`,
];

function replying(status: number, body: unknown) {
  return vi.fn<FetchJson>(async () => ({ status, body }));
}

describe("lever adapter", () => {
  it("builds the form URL on Lever's host", () => {
    const adapter = createLeverAdapter({ fetchJson: replying(200, {}) });
    expect(adapter.formUrl(JOB)).toBe(`https://jobs.lever.co/acme/${POSTING}/apply`);
    expect(adapter.formUrl({ id: "acme.test_co-1:abc" })).toBe("https://jobs.lever.co/acme.test_co-1/abc/apply");
    expect(adapter.hosts).toEqual(["jobs.lever.co"]);
  });

  it.each(UNSAFE_IDS)("builds no URL and sends no request for %j", async (id) => {
    const fetchJson = replying(404, undefined);
    const adapter = createLeverAdapter({ fetchJson });
    expect(adapter.formUrl({ id })).toBeUndefined();
    expect(await adapter.preflight({ id })).toEqual({ kind: "open" });
    expect(fetchJson).not.toHaveBeenCalled();
  });

  it("allows only the host of an overridden form origin", () => {
    const adapter = createLeverAdapter({ fetchJson: replying(200, {}), formOrigin: "http://127.0.0.1:1234" });
    expect(adapter.formUrl(JOB)).toBe(`http://127.0.0.1:1234/acme/${POSTING}/apply`);
    expect(adapter.hosts).toEqual(["127.0.0.1"]);
  });

  it.each([
    [404, { ok: false, error: "Document not found" }, "closed"],
    [200, { id: POSTING }, "open"],
    [200, undefined, "open"],
    [500, "garbage", "open"],
  ])("reads a %i pre-flight reply of %j as %s", async (status, body, kind) => {
    const fetchJson = replying(status, body);
    expect(await createLeverAdapter({ fetchJson }).preflight(JOB)).toEqual({ kind });
    expect(fetchJson.mock.calls).toEqual([[`https://api.lever.co/v0/postings/acme/${POSTING}`]]);
  });

  it.each(["cards[1][field0]", "eeo[gender]", "comments", "constructor", undefined])("does not tag a field named %s", (name) => {
    const adapter = createLeverAdapter({ fetchJson: replying(200, {}) });
    expect(adapter.profileKeyFor({ name, label: "Email", kind: "text" })).toBeUndefined();
  });
});

describe.skipIf(process.env.JOBHUNT_SKIP_BROWSER_TESTS === "1")("lever adapter on a page", () => {
  const formPath = `/acme/${POSTING}/apply`;
  let browser: Browser | undefined;
  let closeBrowser: (() => Promise<void>) | undefined;
  let server: FixtureServer;
  let page: Page;

  beforeAll(async () => {
    const [apply, thanks] = await Promise.all(
      ["apply.html", "thanks.html"].map((name) => readFile(new URL(`./fixtures/ats/lever/${name}`, import.meta.url), "utf8")),
    );
    if (!apply || !thanks) throw new Error("a Lever fixture is empty");
    server = await startFixtureServer({
      [formPath]: (req) => ({ body: req.method === "POST" ? thanks : apply }),
      [`/acme/${POSTING}/thanks`]: { body: "<p>Any wording</p>" },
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
    const adapter = createLeverAdapter({ fetchJson: replying(200, {}), formOrigin: server.origin });
    await page.goto(adapter.formUrl(JOB) ?? "");
    await adapter.reachForm(page, JOB);
    return adapter;
  }

  it("tags the standard fields and leaves custom and EEO questions alone", async () => {
    const adapter = await openForm();
    const fields = await readForm(page);
    expect(fields.map((f) => [f.name, f.kind, f.required, adapter.profileKeyFor(f)])).toEqual([
      ["resume", "file", true, "resume"],
      ["name", "text", true, "fullName"],
      ["email", "email", true, "email"],
      ["phone", "text", false, "phone"],
      ["location", "text", true, "location"],
      ["org", "text", false, "currentCompany"],
      ["urls[LinkedIn]", "text", false, "linkedin"],
      ["urls[GitHub]", "text", false, "github"],
      ["urls[Portfolio]", "text", false, "portfolio"],
      ["cards[00000000-0000-4000-8000-000000000001][field0]", "radio", true, undefined],
      ["cards[00000000-0000-4000-8000-000000000001][field1]", "checkboxes", false, undefined],
      ["cards[00000000-0000-4000-8000-000000000001][field2]", "select", false, undefined],
      ["cards[00000000-0000-4000-8000-000000000001][field3]", "text", false, undefined],
      ["eeo[gender]", "select", false, undefined],
      ["comments", "textarea", false, undefined],
    ]);
  });

  it("reads a custom text question by the question above it, not by the box's placeholder", async () => {
    await openForm();
    const custom = (await readForm(page)).find((f) => f.name?.endsWith("[field3]"));
    // Lever puts the same "Type your response" placeholder in every such box, so answers.json could not tell them apart.
    expect(custom?.label).toBe("What should we call you?");
  });

  it("finds the visible submit button, and confirms only once the thank-you page replaces the form", async () => {
    const adapter = await openForm();
    const button = adapter.submitButton(page);
    expect(await button.getAttribute("id")).toBe("btn-submit");

    // A posting can use the confirmation's words itself.
    await page.locator("h2").evaluate((h) => h.append(" (application submitted by referral)"));
    expect(await adapter.isConfirmed(page)).toBe(false);

    // Empty required fields: the browser refuses to send the form.
    await button.click();
    expect(server.requests.filter((r) => r.method === "POST")).toEqual([]);
    expect(await adapter.isConfirmed(page)).toBe(false);

    await page.locator("[required]").evaluateAll((all) => all.forEach((el) => el.removeAttribute("required")));
    await button.click();
    await page.getByRole("heading", { name: "Application submitted!" }).waitFor();
    expect(server.requests.filter((r) => r.method === "POST").map((r) => r.url)).toEqual([formPath]);
    expect(await adapter.isConfirmed(page)).toBe(true);
  });

  it("finds the submit button by its text when the id is gone", async () => {
    const adapter = await openForm();
    await page.locator("#btn-submit").evaluate((el) => el.removeAttribute("id"));
    expect(await adapter.submitButton(page).getAttribute("class")).toContain("template-btn-submit");
  });

  it("confirms on the /thanks URL whatever the page says", async () => {
    const adapter = createLeverAdapter({ fetchJson: replying(200, {}), formOrigin: server.origin });
    await page.goto(`${server.origin}/acme/${POSTING}/thanks?ref=1`);
    expect(await adapter.isConfirmed(page)).toBe(true);
  });
});
