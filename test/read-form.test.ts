import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { Browser, Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { browserChannel, launchBrowser } from "../src/apply/browser/launch.js";
import { readForm } from "../src/apply/browser/read-form.js";
import type { FormField } from "../src/apply/types.js";
import { startFixtureServer, type FixtureServer } from "./helpers/fixture-server.js";

const generic = new URL("./fixtures/forms/generic.html", import.meta.url);

const expected = [
  { key: "f1", label: "Full name", kind: "text", required: true, options: [], name: "name" },
  { key: "f2", label: "Email", kind: "email", required: true, options: [], name: "email" },
  { key: "f3", label: "Phone", kind: "tel", required: true, options: [], name: "phone" },
  { key: "f4", label: "Portfolio (optional)", kind: "url", required: false, options: [], name: "site" },
  { key: "f5", label: "Years of experience", kind: "number", required: true, options: [], name: "years" },
  { key: "f6", label: "Preferred name", kind: "text", required: false, options: [], name: "nickname" },
  { key: "f7", label: "Who referred you?", kind: "text", required: false, options: [], name: "referral" },
  { key: "f8", label: "Why this role?", kind: "textarea", required: true, options: [], name: "why" },
  { key: "f9", label: "Notice period", kind: "select", required: true, options: ["Immediately", "2 weeks"], name: "notice" },
  { key: "f10", label: "Are you authorized to work?", kind: "radio", required: true, options: ["Yes", "No"], name: "authorized" },
  { key: "f11", label: "Do you need sponsorship?", kind: "radio", required: true, options: ["Yes", "No"], name: "sponsorship" },
  { key: "f12", label: "Which tools do you use?", kind: "checkboxes", required: false, options: ["Docker", "Git"] },
  { key: "f13", label: "I agree to the privacy policy", kind: "checkbox", required: true, options: [], name: "consent" },
  { key: "f14", label: "City", kind: "combobox", required: true, options: [], name: "city" },
  { key: "f15", label: "Resume/CV", kind: "file", required: true, options: [], name: "resume" },
  { key: "f16", label: "Cover letter", kind: "file", required: false, options: [], name: "cover_letter" },
  { key: "f17", label: "Work sample", kind: "file", required: true, options: [], name: "sample" },
] satisfies FormField[];

describe("browserChannel", () => {
  it("defaults to installed Edge on Windows and Playwright's Chromium elsewhere", () => {
    expect(browserChannel({}, "win32")).toBe("msedge");
    expect(browserChannel({ JOBHUNT_BROWSER: "" }, "linux")).toBe("chromium");
  });

  it("takes JOBHUNT_BROWSER and rejects a name it does not know", () => {
    expect(browserChannel({ JOBHUNT_BROWSER: "chrome" }, "win32")).toBe("chrome");
    expect(() => browserChannel({ JOBHUNT_BROWSER: "firefox" }, "win32")).toThrow(/"firefox".*msedge, chrome, chromium/);
  });
});

describe.skipIf(process.env.JOBHUNT_SKIP_BROWSER_TESTS === "1")("readForm", () => {
  let browser: Browser | undefined;
  let closeBrowser: (() => Promise<void>) | undefined;
  let server: FixtureServer;
  let page: Page;

  beforeAll(async () => {
    server = await startFixtureServer({ "/form": { body: await readFile(generic, "utf8") } });
    ({ browser, close: closeBrowser } = await launchBrowser({ channel: browserChannel(process.env, process.platform), headless: true }));
  }, 60_000);

  afterAll(async () => {
    await closeBrowser?.();
    await server.close();
  });

  beforeEach(async () => {
    if (!browser) throw new Error("the browser did not start");
    page = await browser.newPage();
  });

  afterEach(() => page.close());

  it("reads every visible field and ignores hidden inputs and honeypots", async () => {
    await page.goto(`${server.origin}/form`);
    expect(await readForm(page)).toStrictEqual(expected);
  });

  it("stamps controls so option i is the i-th element with the group's key", async () => {
    await page.goto(`${server.origin}/form`);
    await readForm(page);
    expect(await page.locator('[data-jobhunt-key="f1"]').getAttribute("name")).toBe("name");
    const radios = page.locator('[data-jobhunt-key="f10"]');
    expect(await radios.count()).toBe(2);
    expect(await radios.nth(1).getAttribute("value")).toBe("0");
  });

  it("keeps keys on a second read and never reuses one", async () => {
    await page.goto(`${server.origin}/form`);
    const first = await readForm(page);
    expect(await readForm(page)).toStrictEqual(first);

    // The last field goes, and a question appears in the middle of the form.
    await page.evaluate(() => {
      document.querySelector("[name=sample]")?.closest("label")?.remove();
      document.getElementById("why")?.insertAdjacentHTML("afterend", '<label>Visa type *<input name="visa"></label>');
    });
    const second = await readForm(page);
    expect(second.filter((f) => f.name !== "visa")).toStrictEqual(first.slice(0, -1));
    expect(second.find((f) => f.name === "visa")).toStrictEqual({ key: "f18", label: "Visa type", kind: "text", required: true, options: [], name: "visa" });
  });

  it("gives a cloned field its own key", async () => {
    await page.setContent('<form><p><label>Employer<input name="employer"></label></p></form>');
    await readForm(page);
    await page.evaluate(() => {
      const row = document.querySelector("p");
      if (row) row.after(row.cloneNode(true));
    });
    expect((await readForm(page)).map((f) => f.key)).toEqual(["f1", "f2"]);
  });

  it("does not take a section's fieldset for the group of the fields inside it", async () => {
    await page.setContent(`<form><fieldset><legend>About you</legend>
      <label>Name<input name="name"></label>
      <p>Pronouns</p><div><label><input type="radio" name="p">They</label><label><input type="radio" name="p">She</label></div>
      <label><input type="checkbox" name="news">News</label><label><input type="checkbox" name="terms">Terms</label>
    </fieldset></form>`);
    expect((await readForm(page)).map((f) => [f.kind, f.label, f.options])).toEqual([
      ["text", "Name", []],
      ["radio", "Pronouns", ["They", "She"]],
      ["checkbox", "News", []],
      ["checkbox", "Terms", []],
    ]);
  });

  it("tells unlabelled boxes apart by the text above them, and uses the placeholder under a heading", async () => {
    await page.setContent(`<form><h2>Apply now</h2><div><input placeholder="Your email"></div>
      <div><div>Years of PHP experience? *</div><div><input placeholder="Type your response"></div></div>
      <div><div>What is your notice period?</div><div><input placeholder="Type your response"></div></div></form>`);
    const fields = await readForm(page);
    expect(fields.map((f) => [f.label, f.required])).toEqual([
      ["Your email", false],
      ["Years of PHP experience?", true],
      ["What is your notice period?", false],
    ]);
  });

  it("works when run by tsx, whose compiler rewrites the in-page function", () => {
    // Vitest compiles differently, so only a real tsx process shows whether the reader survives it.
    const script = `
      import { browserChannel, launchBrowser } from ${JSON.stringify(new URL("../src/apply/browser/launch.ts", import.meta.url).href)};
      import { readForm } from ${JSON.stringify(new URL("../src/apply/browser/read-form.ts", import.meta.url).href)};
      const { browser, close } = await launchBrowser({ channel: browserChannel(process.env, process.platform), headless: true });
      try {
        const page = await browser.newPage();
        await page.goto(${JSON.stringify(generic.href)});
        console.log(JSON.stringify(await readForm(page)));
      } finally {
        await close();
      }`;
    const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { encoding: "utf8", timeout: 50_000 });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(expected);
  }, 60_000);
});
