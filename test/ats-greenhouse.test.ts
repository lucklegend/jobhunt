import { readFile } from "node:fs/promises";
import type { Browser, Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createGreenhouseAdapter } from "../src/apply/ats/greenhouse.js";
import { createFetchJson } from "../src/apply/http.js";
import { browserChannel, launchBrowser } from "../src/apply/browser/launch.js";
import { readForm } from "../src/apply/browser/read-form.js";
import type { FieldSpec } from "../src/apply/types.js";
import { startFixtureServer, type FixtureServer } from "./helpers/fixture-server.js";

function fixture(name: string): Promise<string> {
  return readFile(new URL(`./fixtures/ats/greenhouse/${name}`, import.meta.url), "utf8");
}

function answering(status: number, body?: unknown) {
  const urls: string[] = [];
  const adapter = createGreenhouseAdapter({
    fetchJson: async (url) => {
      urls.push(url);
      return { status, body };
    },
  });
  return { adapter, urls };
}

const unsafeIds = ["ac/me:1", "acme:12a", "acme", ":1", "acme:", "..:1", ".:1", "acme:1:2", "acme?x=:1", "acme@evil.example:1", "acme:1\n", `acme:${"1".repeat(21)}`, `${"a".repeat(101)}:1`];

describe("greenhouse formUrl", () => {
  const { adapter } = answering(200);

  it("builds the hosted form's URL from the stored id", () => {
    expect(adapter.formUrl({ id: "acme:123" })).toBe("https://job-boards.greenhouse.io/acme/jobs/123");
    expect(adapter.formUrl({ id: "acme.co_-1:123" })).toBe("https://job-boards.greenhouse.io/acme.co_-1/jobs/123");
    expect(adapter.hosts).toEqual(["job-boards.greenhouse.io", "boards.greenhouse.io"]);
  });

  it.each(unsafeIds)("refuses %j", (id) => {
    expect(adapter.formUrl({ id })).toBeUndefined();
  });
});

describe("greenhouse preflight", () => {
  it("reports a 404 as closed", async () => {
    const { adapter, urls } = answering(404, { status: 404, error: "Job not found" });
    expect(await adapter.preflight({ id: "acme:123" })).toEqual({ kind: "closed" });
    expect(urls).toEqual(["https://boards-api.greenhouse.io/v1/boards/acme/jobs/123?questions=true"]);
  });

  it("maps the published questions to fields", async () => {
    const { adapter } = answering(200, JSON.parse(await fixture("questions.json")));
    expect(await adapter.preflight({ id: "acme:123" })).toEqual({
      kind: "open",
      fields: [
        { label: "First Name", kind: "text", required: true, options: [], name: "first_name", profileKey: "firstName" },
        { label: "Last Name", kind: "text", required: true, options: [], name: "last_name", profileKey: "lastName" },
        { label: "Email", kind: "text", required: true, options: [], name: "email", profileKey: "email" },
        { label: "Phone", kind: "text", required: false, options: [], name: "phone", profileKey: "phone" },
        { label: "Resume/CV", kind: "file", required: true, options: [], name: "resume", profileKey: "resume" },
        { label: "LinkedIn Profile", kind: "text", required: true, options: [], name: "question_1001" },
        { label: "Do you require visa sponsorship?", kind: "select", required: true, options: ["Yes", "No"], name: "question_1002" },
        { label: "Anything else you want to tell us?", kind: "textarea", required: false, options: [], name: "question_1003" },
        { label: "Which languages do you speak?", kind: "checkboxes", required: false, options: ["English", "Filipino", "Spanish"], name: "question_1004[]" },
        { label: "Location", kind: "text", required: false, options: [], name: "location", profileKey: "location" },
        { label: "VeteranStatus", kind: "select", required: false, options: ["I don't wish to answer", "I am not a protected veteran"], name: "veteran_status" },
        { label: "Age range", kind: "select", required: false, options: ["Under 40", "I don't wish to answer"] },
      ] satisfies FieldSpec[],
    });
  });

  it.each([
    [200, undefined],
    [200, { questions: "none" }],
    [200, { questions: [{ label: 7, fields: [] }] }],
    [500, { questions: [] }],
    [429, undefined],
  ])("leaves it to the page on status %i with body %j", async (status, body) => {
    expect(await answering(status, body).adapter.preflight({ id: "acme:123" })).toEqual({ kind: "open" });
  });

  it("asks nothing for an id it cannot trust", async () => {
    const { adapter, urls } = answering(404);
    expect(await adapter.preflight({ id: "../..:1" })).toEqual({ kind: "open" });
    expect(urls).toEqual([]);
  });
});

describe("greenhouse profileKeyFor", () => {
  const { adapter } = answering(200);

  it("goes by name first, then by label", () => {
    expect(adapter.profileKeyFor({ name: "first_name", label: "Prénom", kind: "text" })).toBe("firstName");
    expect(adapter.profileKeyFor({ name: "renamed", label: "Last Name", kind: "text" })).toBe("lastName");
  });

  it("leaves the employer's own questions and other uploads alone", () => {
    expect(adapter.profileKeyFor({ name: "question_1", label: "Email", kind: "text" })).toBeUndefined();
    expect(adapter.profileKeyFor({ name: "cover_letter", label: "Cover Letter", kind: "file" })).toBeUndefined();
    expect(adapter.profileKeyFor({ name: "resume", label: "Resume/CV", kind: "textarea" })).toBeUndefined();
    expect(adapter.profileKeyFor({ name: "email", label: "Email", kind: "file" })).toBeUndefined();
  });
});

describe.skipIf(process.env.JOBHUNT_SKIP_BROWSER_TESTS === "1")("greenhouse pages", () => {
  let browser: Browser | undefined;
  let closeBrowser: (() => Promise<void>) | undefined;
  let server: FixtureServer;
  let page: Page;
  const job = { id: "acme:123" };

  beforeAll(async () => {
    server = await startFixtureServer({
      "/acme/jobs/123": { body: await fixture("job.html") },
      "/acme/jobs/123/confirmation": { body: await fixture("confirmation.html") },
      "/embed/job_app": { body: await fixture("embed.html") },
      "/thanks": { body: await fixture("confirmation.html") },
      "/heavy": { body: Array.from({ length: 150 }, (_, i) => `<img src="/pixel?${i}">`).join("") },
      "/careers": { body: "<h1>Careers at Acme</h1><p>Thank you for applying</p>" },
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
    server.requests.length = 0;
  });

  afterEach(() => page.close());

  function localAdapter() {
    return createGreenhouseAdapter({ fetchJson: createFetchJson(), formOrigin: server.origin, apiOrigin: server.origin });
  }

  /** The fixture server is also reachable as localhost, which is not on the adapter's list of hosts. */
  function employerSite(path: string): string {
    const url = new URL(path, server.origin);
    url.hostname = "localhost";
    return url.href;
  }

  async function openRedirected(from: string, to: string): Promise<void> {
    await page.route(`${server.origin}${from}`, (route) => route.fulfill({ status: 302, headers: { location: to } }));
    await page.goto(`${server.origin}${from}`);
  }

  function embedRequests(): string[] {
    return server.requests.map((r) => r.url).filter((url) => url.startsWith("/embed/"));
  }

  it("reaches the form and tags Greenhouse's own fields", async () => {
    const adapter = localAdapter();
    await page.goto(adapter.formUrl(job) ?? "");
    await adapter.reachForm(page, job);
    const fields = (await readForm(page)).map((f) => [f.name, f.label, f.kind, f.required, adapter.profileKeyFor(f)]);
    expect(fields).toEqual([
      ["first_name", "First Name", "text", true, "firstName"],
      ["last_name", "Last Name", "text", true, "lastName"],
      ["email", "Email", "text", true, "email"],
      ["country", "Country", "combobox", false, undefined],
      ["phone", "Phone", "tel", false, "phone"],
      ["candidate-location", "Location (City)", "combobox", false, "location"],
      ["resume", "Resume/CV", "file", true, "resume"],
      ["question_1001", "LinkedIn Profile", "text", true, undefined],
      ["question_1002", "Do you require visa sponsorship?", "combobox", true, undefined],
      ["question_1003", "Anything else you want to tell us?", "textarea", false, undefined],
      ["question_1004[]", "Which languages do you speak?", "combobox", false, undefined],
      ["veteran_status", "Veteran Status", "combobox", false, undefined],
    ]);
    expect(embedRequests()).toEqual([]);
  });

  it("submits with the form's button, not the Apply button above it", async () => {
    const adapter = localAdapter();
    await page.goto(`${server.origin}/acme/jobs/123`);
    expect(await adapter.submitButton(page).count()).toBe(1);
    expect(await adapter.submitButton(page).getAttribute("type")).toBe("submit");
    // The job description says "Thank you for applying", which must not pass for a confirmation.
    expect(await adapter.isConfirmed(page)).toBe(false);
    // An unanswered required dropdown holds the submit back.
    await page.locator("#question_1002").click();
    await page.getByRole("option", { name: "No" }).click();
    await adapter.submitButton(page).click();
    await page.waitForURL("**/confirmation");
    expect(await adapter.isConfirmed(page)).toBe(true);
  });

  it("recognises a confirmation by its text, but only on an allowed host", async () => {
    const adapter = localAdapter();
    await page.goto(`${server.origin}/thanks`);
    expect(await adapter.isConfirmed(page)).toBe(true);
    await page.goto(employerSite("/thanks"));
    expect(await adapter.isConfirmed(page)).toBe(false);
  });

  it("falls back to the embeddable form when the board redirects to the employer's site", async () => {
    await openRedirected("/acme/jobs/123", employerSite("/careers"));
    await localAdapter().reachForm(page, job);
    expect(page.url()).toBe(`${server.origin}/embed/job_app?for=acme&token=123`);
    expect(await localAdapter().submitButton(page).count()).toBe(1);
  });

  it("tries the embeddable form once and then stays off the allowed hosts", async () => {
    let tries = 0;
    await page.route("**/embed/job_app?*", (route) => {
      tries++;
      return route.fulfill({ status: 302, headers: { location: employerSite("/careers") } });
    });
    await openRedirected("/acme/jobs/123", employerSite("/careers"));
    await localAdapter().reachForm(page, job);
    expect(tries).toBe(1);
    expect(page.url()).toBe(employerSite("/careers"));
  });

  it("falls back however many requests the employer's page made", async () => {
    // Playwright only remembers about the last 100, so the redirect is long gone from its history.
    await openRedirected("/acme/jobs/123", employerSite("/heavy"));
    expect(server.requests.filter((r) => r.url.startsWith("/pixel"))).toHaveLength(150);
    await localAdapter().reachForm(page, job);
    expect(page.url()).toBe(`${server.origin}/embed/job_app?for=acme&token=123`);
  });

  it("builds no embed URL from an id it cannot trust", async () => {
    await page.goto(employerSite("/careers"));
    await localAdapter().reachForm(page, { id: "..:1" });
    expect(page.url()).toBe(employerSite("/careers"));
    expect(embedRequests()).toEqual([]);
  });
});
