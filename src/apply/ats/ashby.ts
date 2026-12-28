import type { Job } from "../../match/prefilter.js";
import type { AtsAdapter, FormField, ProfileKey } from "../types.js";

export interface AshbyAdapterDeps {
  /** Override for tests, such as "http://127.0.0.1:1234". Only this origin's host may be navigated to. */
  formOrigin?: string;
}

// Ashby draws the form without a <form> element. These class names are fixed, unlike the hashed ones beside them.
const FORM = ".ashby-application-form-container";
const SUBMIT = ".ashby-application-form-submit-button";
const SUCCESS = ".ashby-application-form-success-container";
const FORM_TIMEOUT_MS = 20_000;

// Maps, because the names and labels come from the page and an object would also answer to "constructor".
const KEYS_BY_NAME = new Map<string | undefined, ProfileKey>([
  ["_systemfield_name", "fullName"],
  ["_systemfield_email", "email"],
  ["_systemfield_resume", "resume"],
  ["_systemfield_location", "location"],
]);

/** Phone is a custom field named by a UUID, and the location box has no name at all. */
const KEYS_BY_LABEL = new Map<string, ProfileKey>([
  ["name", "fullName"],
  ["email", "email"],
  ["phone", "phone"],
  ["resume", "resume"],
  ["location", "location"],
]);

export function createAshbyAdapter({ formOrigin = "https://jobs.ashbyhq.com" }: AshbyAdapterDeps = {}): AtsAdapter {
  return {
    name: "ashby",
    hosts: [new URL(formOrigin).hostname],

    formUrl(job) {
      const path = postingPath(job);
      return path && `${formOrigin}/${path}/application`;
    },

    // Ashby has no public way to ask about one posting; the page itself says when the job is gone.
    preflight: async () => ({ kind: "open" }),

    // The page is drawn by a script after it loads. An employer's surveys can add more containers below the first.
    async reachForm(page) {
      await page.locator(FORM).first().waitFor({ state: "visible", timeout: FORM_TIMEOUT_MS });
    },

    profileKeyFor,

    submitButton: (page) => page.locator(SUBMIT).or(page.getByRole("button", { name: /^submit application$/i })),

    // Not by its text, which the employer can replace. The panel takes the form's place at the same URL.
    isConfirmed: (page) => page.locator(SUCCESS).first().isVisible(),
  };
}

/** "{org}/{id}" for use in a URL, or undefined when source_id ("org:uuid") holds anything unsafe. */
function postingPath(job: Pick<Job, "id">): string | undefined {
  const [, org, id] = /^([A-Za-z0-9._-]{1,100}):([A-Za-z0-9-]{1,64})$/.exec(job.id) ?? [];
  // "." and ".." survive encoding, and a URL parser resolves them to a different path.
  if (!org || !id || /^\.+$/.test(org)) return undefined;
  return `${encodeURIComponent(org)}/${encodeURIComponent(id)}`;
}

function profileKeyFor({ name, label, kind }: Pick<FormField, "name" | "label" | "kind">): ProfileKey | undefined {
  const key = KEYS_BY_NAME.get(name) ?? KEYS_BY_LABEL.get(label.trim().toLowerCase());
  return (key === "resume") === (kind === "file") ? key : undefined;
}
