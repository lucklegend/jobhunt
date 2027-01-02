import type { Page } from "playwright-core";
import type { Job } from "../../match/prefilter.js";
import type { AtsAdapter, FetchJson, ProfileKey } from "../types.js";

export interface LeverAdapterDeps {
  fetchJson: FetchJson;
  /** Overrides for tests, such as "http://127.0.0.1:1234". Only the form origin's host may be navigated to. */
  formOrigin?: string;
  apiOrigin?: string;
}

const FORM = "#application-form";
const FORM_TIMEOUT_MS = 20_000;

// Custom questions (cards[...]) and EEO questions (eeo[...]) are left out on purpose.
// A Map, because the names come from the page and an object would also answer to "constructor".
const PROFILE_KEYS = new Map<string | undefined, ProfileKey>([
  ["name", "fullName"],
  ["email", "email"],
  ["phone", "phone"],
  ["org", "currentCompany"],
  ["location", "location"],
  ["urls[LinkedIn]", "linkedin"],
  ["urls[GitHub]", "github"],
  ["urls[Portfolio]", "portfolio"],
  ["resume", "resume"],
]);

export function createLeverAdapter({
  fetchJson,
  formOrigin = "https://jobs.lever.co",
  apiOrigin = "https://api.lever.co",
}: LeverAdapterDeps): AtsAdapter {
  return {
    name: "lever",
    hosts: [new URL(formOrigin).hostname],

    formUrl(job) {
      const path = postingPath(job);
      return path && `${formOrigin}/${path}/apply`;
    },

    async preflight(job) {
      const path = postingPath(job);
      if (!path) return { kind: "open" };
      const { status } = await fetchJson(`${apiOrigin}/v0/postings/${path}`);
      return { kind: status === 404 ? "closed" : "open" };
    },

    // The form URL opens the form itself, so there is no "Apply" button to click first.
    async reachForm(page) {
      await page.locator(FORM).waitFor({ state: "visible", timeout: FORM_TIMEOUT_MS });
    },

    profileKeyFor: (field) => PROFILE_KEYS.get(field.name),

    // Text typed into the location is cleared again unless one of these was clicked. They have no ARIA roles.
    suggestions: (page, field) => (field.name === "location" ? page.locator(".dropdown-location") : undefined),

    // Not button[type=submit]: Lever's is hidden, and the visible type=button runs hCaptcha before clicking it.
    submitButton: (page) => page.locator("#btn-submit").or(page.getByRole("button", { name: "Submit application" })),

    isConfirmed,
  };
}

/** "{company}/{id}" for use in a URL, or undefined when source_id ("company:uuid") holds anything unsafe. */
function postingPath(job: Pick<Job, "id">): string | undefined {
  const [, company, id] = /^([A-Za-z0-9._-]{1,100}):([A-Za-z0-9-]{1,64})$/.exec(job.id) ?? [];
  // "." and ".." survive encoding, and a URL parser resolves them to a different path.
  if (!company || !id || /^\.+$/.test(company)) return undefined;
  return `${encodeURIComponent(company)}/${encodeURIComponent(id)}`;
}

async function isConfirmed(page: Page): Promise<boolean> {
  if (/\/thanks\/?$/.test(new URL(page.url()).pathname)) return true;
  // While the form is still there, the words can only come from the posting's own text or questions.
  if ((await page.locator(FORM).count()) > 0) return false;
  return page.getByText(/application submitted/i).first().isVisible();
}
