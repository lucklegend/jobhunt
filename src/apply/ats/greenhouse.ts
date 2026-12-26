import type { Locator, Page } from "playwright-core";
import { z } from "zod";
import type { Job } from "../../match/prefilter.js";
import type { AtsAdapter, FetchJson, FieldKind, FieldSpec, FormField, Preflight, ProfileKey } from "../types.js";

export interface GreenhouseDeps {
  fetchJson: FetchJson;
  /** Replaces the production origins in tests; the paths stay the same. */
  formOrigin?: string;
  apiOrigin?: string;
}

const HOSTS = ["job-boards.greenhouse.io", "boards.greenhouse.io"];
const FORM_TIMEOUT_MS = 20_000;
const CONFIRMATION_TEXT = /thank you for applying|application (has been )?(received|submitted)/i;

interface JobRef {
  token: string;
  id: string;
}

/** Greenhouse's own fields. `location` is the API's name for what the page calls `candidate-location`. */
const STANDARD_FIELDS = [
  { key: "firstName", names: ["first_name"], label: /^first name$/i },
  { key: "lastName", names: ["last_name"], label: /^last name$/i },
  { key: "email", names: ["email"], label: /^email$/i },
  { key: "phone", names: ["phone"], label: /^phone$/i },
  { key: "location", names: ["candidate-location", "location"], label: /^location \(city\)$/i },
  { key: "resume", names: ["resume"], label: /^resume(\/cv)?$/i },
] satisfies { key: ProfileKey; names: string[]; label: RegExp }[];

const QuestionSchema = z.object({
  label: z.string(),
  required: z.boolean().nullish(),
  fields: z.array(z.object({ name: z.string(), type: z.string(), values: z.array(z.object({ label: z.string() })).nullish() })),
});

/** Demographic questions carry their type and options directly instead of in `fields`. */
const DemographicQuestionSchema = z.object({
  label: z.string(),
  required: z.boolean().nullish(),
  type: z.string(),
  answer_options: z.array(z.object({ label: z.string() })),
});

const JobSchema = z.object({
  questions: z.array(QuestionSchema),
  location_questions: z.array(QuestionSchema).nullish(),
  compliance: z.array(z.object({ questions: z.array(QuestionSchema) })).nullish(),
  demographic_questions: z.object({ questions: z.array(DemographicQuestionSchema) }).nullish(),
});

export function createGreenhouseAdapter(deps: GreenhouseDeps): AtsAdapter {
  const formOrigin = new URL(deps.formOrigin ?? "https://job-boards.greenhouse.io").origin;
  const apiOrigin = new URL(deps.apiOrigin ?? "https://boards-api.greenhouse.io").origin;
  const hosts = deps.formOrigin ? [...HOSTS, new URL(formOrigin).hostname] : HOSTS;

  function isOnHost(page: Page): boolean {
    return hosts.includes(new URL(page.url()).hostname);
  }

  function formUrl(job: Pick<Job, "id">): string | undefined {
    const ref = parseJobId(job.id);
    return ref && `${formOrigin}/${encodeURIComponent(ref.token)}/jobs/${encodeURIComponent(ref.id)}`;
  }

  async function preflight(job: Pick<Job, "id">): Promise<Preflight> {
    const ref = parseJobId(job.id);
    if (!ref) return { kind: "open" };
    const path = `/v1/boards/${encodeURIComponent(ref.token)}/jobs/${encodeURIComponent(ref.id)}?questions=true`;
    const { status, body } = await deps.fetchJson(`${apiOrigin}${path}`);
    if (status === 404) return { kind: "closed" };
    const parsed = status === 200 ? JobSchema.safeParse(body) : undefined;
    return parsed?.success ? { kind: "open", fields: fieldSpecs(parsed.data) } : { kind: "open" };
  }

  /**
   * An employer that turned the hosted board off redirects to its own site; the embeddable form usually still
   * works, so that is tried once. If it leaves the allowed hosts too, the page is left there for the caller's host check.
   */
  async function reachForm(page: Page, job: Pick<Job, "id">): Promise<void> {
    if (!isOnHost(page)) {
      const ref = parseJobId(job.id);
      if (!ref) return;
      const embedUrl = `${formOrigin}/embed/job_app?${new URLSearchParams({ for: ref.token, token: ref.id })}`;
      await page.goto(embedUrl, { timeout: FORM_TIMEOUT_MS, waitUntil: "domcontentloaded" });
      if (!isOnHost(page)) return;
    }
    await applicationForm(page).waitFor({ state: "visible", timeout: FORM_TIMEOUT_MS });
  }

  async function isConfirmed(page: Page): Promise<boolean> {
    if (!isOnHost(page)) return false;
    if (/\/confirmation\/?$/.test(new URL(page.url()).pathname)) return true;
    // A job description can contain the same words, but it is shown together with the form.
    return CONFIRMATION_TEXT.test(await page.locator("body").innerText()) && (await applicationForm(page).count()) === 0;
  }

  return { name: "greenhouse", hosts, formUrl, preflight, reachForm, profileKeyFor, submitButton, isConfirmed };
}

/** Splits a stored `token:id`. A token made only of dots is refused because a URL resolves it as a parent folder. */
function parseJobId(id: string): JobRef | undefined {
  const match = /^(?!\.+:)([A-Za-z0-9._-]{1,100}):(\d{1,20})$/.exec(id);
  return match?.[1] && match[2] ? { token: match[1], id: match[2] } : undefined;
}

function applicationForm(page: Page): Locator {
  return page.locator("form", { has: page.locator("#first_name") });
}

/** Looks inside the form only: the "Apply" button above the job description also reads "Submit application". */
function submitButton(page: Page): Locator {
  const form = applicationForm(page);
  return form.locator("button[type=submit]").or(form.getByRole("button", { name: /^submit application$/i }));
}

function profileKeyFor({ name, label, kind }: Pick<FormField, "name" | "label" | "kind">): ProfileKey | undefined {
  // The employer's own question, whatever its label says: the user's stored answers come first for those.
  if (name?.startsWith("question_")) return undefined;
  const field =
    STANDARD_FIELDS.find((f) => name && f.names.includes(name)) ?? STANDARD_FIELDS.find((f) => f.label.test(label.trim()));
  return field && (field.key === "resume") === (kind === "file") ? field.key : undefined;
}

function fieldSpecs(job: z.infer<typeof JobSchema>): FieldSpec[] {
  const compliance = (job.compliance ?? []).flatMap((section) => section.questions);
  const demographic = (job.demographic_questions?.questions ?? []).map(({ label, required, type, answer_options }) => ({
    label,
    required,
    fields: [{ name: undefined, type, values: answer_options }],
  }));
  return [...job.questions, ...(job.location_questions ?? []), ...compliance, ...demographic].flatMap(({ label, required, fields }) => {
    // "Resume/CV" offers an upload or a text box; the upload is the one that gets filled.
    const field = fields.find((f) => f.type === "input_file") ?? fields.find((f) => kindOf(f.type));
    const kind = field && kindOf(field.type);
    if (!kind) return [];
    const { name } = field;
    const spec = { label: clean(label), kind, required: required ?? false, options: (field.values ?? []).map((v) => clean(v.label)), name };
    const profileKey = profileKeyFor(spec);
    return [{ ...spec, ...(profileKey ? { profileKey } : {}) }];
  });
}

/** Undefined for hidden inputs and for types this does not know; the page itself shows what those need. */
function kindOf(type: string): FieldKind | undefined {
  switch (type) {
    case "input_text":
      return "text";
    case "textarea":
      return "textarea";
    case "input_file":
      return "file";
    case "multi_value_single_select":
      return "select";
    case "multi_value_multi_select":
      return "checkboxes";
    default:
      return undefined;
  }
}

function clean(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
