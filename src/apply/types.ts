import type { Locator, Page } from "playwright-core";
import type { Job } from "../match/prefilter.js";
import type { StoredJob } from "../store/db.js";

export type AtsName = "greenhouse" | "lever" | "ashby";
export type ApplyMode = "dry_run" | "submit";
export type FieldKind = "text" | "email" | "tel" | "url" | "number" | "textarea" | "select" | "radio" | "checkbox" | "checkboxes" | "combobox" | "file";
export type ProfileKey = "firstName" | "lastName" | "fullName" | "email" | "phone" | "city" | "country" | "location"
  | "linkedin" | "github" | "gitlab" | "portfolio" | "currentCompany" | "currentTitle" | "resume";

export interface FormField {
  /** Value of the data-jobhunt-key attribute the reader stamps on the control; the session finds it again by this. */
  key: string;
  label: string;            // visible question text, trailing "*" / "(required)" removed
  kind: FieldKind;
  required: boolean;
  options: string[];        // visible option labels (select/radio/checkboxes; combobox: [] until typed)
  name?: string;            // name or id attribute
  profileKey?: ProfileKey;  // set by the adapter for the ATS's own standard fields
}
/** A question known before the page loads (Greenhouse pre-flight): no DOM key yet. */
export type FieldSpec = Omit<FormField, "key">;

export type FillSource = { from: "profile"; key: ProfileKey } | { from: "answers"; id: string };
export interface FieldFill<F extends FieldSpec = FormField> { field: F; value: string; source: FillSource }
//   value: text to type, option label to pick, "checked" for a checkbox, or an absolute file path
export interface FillPlan<F extends FieldSpec = FormField> { fills: FieldFill<F>[]; missingRequired: F[]; leftBlank: F[] }

export type BlockerKind = "captcha" | "login" | "closed" | "off_site" | "unexpected";
export interface Blocker { kind: BlockerKind; detail: string }
export type SubmitResult = { kind: "confirmed" } | { kind: "rejected"; errors: string[] } | { kind: "blocked"; blocker: Blocker } | { kind: "unconfirmed" };
export type FillResult = { ok: true } | { ok: false; reason: string };

export interface FormSession {
  url(): string;
  blocker(): Promise<Blocker | undefined>;
  readFields(): Promise<FormField[]>;      // generic reader + adapter.profileKeyFor tagging
  fill(fill: FieldFill): Promise<FillResult>;
  screenshot(path: string): Promise<void>; // full page
  submit(): Promise<SubmitResult>;         // throws in dry_run mode
  blockedRequests(): string[];             // dry run: URLs the PII guard aborted
  close(): Promise<void>;
}

export type Preflight = { kind: "closed" } | { kind: "open"; fields?: FieldSpec[] };
export type FetchJson = (url: string) => Promise<{ status: number; body: unknown }>;

export interface AtsAdapter {
  readonly name: AtsName;
  /** Hostnames the form may live on; any other host is off_site. */
  readonly hosts: readonly string[];
  /** Undefined when source_id does not parse into a safe token and id. */
  formUrl(job: Pick<Job, "id">): string | undefined;
  preflight(job: Pick<Job, "id">): Promise<Preflight>;
  /** After navigation: click "Apply" if needed, wait until the form is visible. */
  reachForm(page: Page, job: Pick<Job, "id">): Promise<void>;
  profileKeyFor(field: Pick<FormField, "name" | "label" | "kind">): ProfileKey | undefined;
  /** The suggestions of a text field that only keeps a value picked from its list; undefined for every other field. */
  suggestions?(page: Page, field: Pick<FormField, "name">): Locator | undefined;
  submitButton(page: Page): Locator;
  isConfirmed(page: Page): Promise<boolean>;
}

export type AttemptOutcome = "filled" | "submitted" | "unconfirmed" | "needs_review" | "closed" | "error";
export interface AttemptResult {
  outcome: AttemptOutcome;
  reason?: string;
  recordPath?: string;
  screenshotPath?: string;
  blocker?: BlockerKind;
  /** False when the job was settled before any page was opened; the run loop then waits less. Absent means true. */
  openedPage?: boolean;
}
export type ApplyOneFn = (job: StoredJob, adapter: AtsAdapter, ctx: { attemptId: number; localDay: string; markSubmitting: () => void }) => Promise<AttemptResult>;
