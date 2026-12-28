import { basename } from "node:path";
import type { Job } from "../match/prefilter.js";
import { safeText, type artifactPaths, type AttemptRecord, type RecordField, type writeRecord } from "./artifacts.js";
import { planFill, type PlanInput } from "./plan-fill.js";
import type {
  ApplyMode, ApplyOneFn, AtsAdapter, AttemptResult, Blocker, FieldFill, FieldSpec, FillPlan, FormField, FormSession, SubmitResult,
} from "./types.js";

export interface ApplyOneDeps extends PlanInput {
  mode: ApplyMode;
  dataDir: string;
  openSession: (
    adapter: AtsAdapter,
    job: Pick<Job, "id">,
  ) => Promise<{ kind: "session"; session: FormSession } | { kind: "blocked"; blocker: Blocker }>;
  writeRecord: typeof writeRecord;
  artifactPaths: typeof artifactPaths;
  now: () => Date;
}

/** How an attempt ended; the paths and openedPage are added on the way out. */
type Ending = Pick<AttemptResult, "outcome" | "reason" | "blocker">;

/** What is known about the attempt so far, for the record and for whatever stops it. */
interface Trace {
  /** By field key, in the order the fields were first seen. */
  fields: Map<string, RecordField>;
  missingRequired: string[];
  /** Values meant for the page. Remote text can echo them, and they must not reach a reason. */
  values: Set<string>;
  openedPage: boolean;
  /** True once markSubmitting() has returned: from then on the application may have gone out. */
  submitting: boolean;
  screenshotPath?: string;
  recordPath?: string;
  blockedRequests?: string[];
  submitResult?: SubmitResult;
}

const MAX_FILL_PASSES = 3;
const NOT_CONFIRMED = "submitted, no confirmation seen; check your email before applying again";

/** Takes one job from its form URL to a filled form (dry run) or a sent application (submit mode). */
export function createApplyOne(deps: ApplyOneDeps): ApplyOneFn {
  return async function applyOne(job, adapter, { attemptId, localDay, markSubmitting }) {
    const startedAt = deps.now().toISOString();
    const trace: Trace = { fields: new Map(), missingRequired: [], values: new Set(), openedPage: false, submitting: false };

    function withTrace(ending: Ending): AttemptResult {
      const { recordPath, screenshotPath, openedPage } = trace;
      return { ...ending, reason: ending.reason && safeText(ending.reason), recordPath, screenshotPath, openedPage };
    }

    let formUrl: string | undefined;
    let files: ReturnType<typeof artifactPaths>;
    try {
      formUrl = adapter.formUrl(job);
      if (!formUrl) return withTrace({ outcome: "needs_review", reason: "could not build a form URL" });
      files = deps.artifactPaths(deps.dataDir, { localDay, attemptId, ats: adapter.name, company: job.company, title: job.title });
    } catch (err) {
      return withTrace({ outcome: "error", reason: errorText(err, trace) });
    }
    const target = { jobKey: job.key, ats: adapter.name, formUrl, mode: deps.mode, startedAt };

    async function saveRecord({ outcome, reason }: Ending): Promise<void> {
      const { missingRequired, blockedRequests, submitResult } = trace;
      await deps.writeRecord(files.record, {
        ...target,
        finishedAt: deps.now().toISOString(),
        outcome,
        reason: reason && safeText(reason),
        fields: [...trace.fields.values()],
        missingRequired,
        blockedRequests,
        submitResult,
      } satisfies AttemptRecord);
      trace.recordPath = files.record;
    }

    async function runForm(session: FormSession): Promise<Ending> {
      const stopped = (await fillForm(session, deps, trace)) ?? (await lateBlocker(session, trace));
      if (stopped) {
        if (await tryScreenshot(session, files.screenshot)) trace.screenshotPath = files.screenshot;
        return stopped;
      }

      await session.screenshot(files.screenshot);
      trace.screenshotPath = files.screenshot;
      if (deps.mode !== "submit") return { outcome: "filled" };

      // Stays on disk if the process dies during the submit. If it cannot be written, nothing is submitted.
      await saveRecord({ outcome: "unconfirmed", reason: NOT_CONFIRMED });
      // Throws when this application must not be sent; that ends the attempt as an error, before the click.
      markSubmitting();
      trace.submitting = true;
      const result = await session.submit();
      trace.submitResult = result;
      if (result.kind === "confirmed") await tryScreenshot(session, files.confirmation);
      return submitEnding(result, trace);
    }

    async function attempt(): Promise<Ending> {
      const preflight = await adapter.preflight(job);
      if (preflight.kind === "closed") return { outcome: "closed" };
      if (preflight.fields) {
        const plan = planFill(preflight.fields, deps);
        if (plan.missingRequired.length > 0) {
          preflight.fields.forEach((field, i) => trace.fields.set(`preflight${i}`, recordField(field, plan)));
          return missingEnding(plan.missingRequired, trace);
        }
      }

      trace.openedPage = true;
      const opened = await deps.openSession(adapter, job);
      if (opened.kind === "blocked") return blockedEnding(opened.blocker, trace);
      const { session } = opened;
      try {
        return await runForm(session);
      } finally {
        // A failed close says nothing about the application, so it must not replace the result.
        await session.close().catch(() => undefined);
        if (deps.mode === "dry_run") trace.blockedRequests = session.blockedRequests();
      }
    }

    let ending: Ending;
    try {
      ending = await attempt();
    } catch (err) {
      const reason = errorText(err, trace);
      ending = trace.submitting
        ? { outcome: "unconfirmed", reason: `${NOT_CONFIRMED} (${reason})`, blocker: "unexpected" }
        : { outcome: "error", reason };
    }

    try {
      await saveRecord(ending);
    } catch (err) {
      const note = `the record could not be written: ${errorText(err, trace)}`;
      // The record is what a dry run is for, and a "filled" job is not tried again.
      ending =
        ending.outcome === "filled"
          ? { outcome: "error", reason: note }
          : { ...ending, reason: ending.reason ? `${ending.reason}; ${note}` : note };
    }
    return withTrace(ending);
  };
}

/** Fills the form, reading it again after each pass because answers can reveal new questions. Returns why it stopped, if it did. */
async function fillForm(session: FormSession, input: PlanInput, trace: Trace): Promise<Ending | undefined> {
  const filled = new Set<string>();
  for (let pass = 1; ; pass++) {
    const fields = await session.readFields();
    if (fields.length === 0) return blockedEnding({ kind: "unexpected", detail: "no form fields found" }, trace);

    // An answer can also make a question required that was optional, and left blank, before.
    const pending = fields.filter((f) => !filled.has(f.key) && (f.required || !trace.fields.has(f.key)));
    const plan = planFill(pending, input);
    for (const field of pending) trace.fields.set(field.key, recordField(field, plan));
    if (plan.missingRequired.length > 0) return missingEnding(plan.missingRequired, trace);
    if (plan.fills.length === 0) return undefined;

    if (pass > MAX_FILL_PASSES) {
      for (const { field } of plan.fills) noteFillError(field, "not filled: the form kept changing", trace);
      const empty = plan.fills.map((f) => f.field).filter((f) => f.required);
      if (empty.length === 0) return undefined;
      return { outcome: "needs_review", reason: `required fields still empty after ${MAX_FILL_PASSES} passes: ${withoutValues(labels(empty), trace)}` };
    }

    for (const { field, value } of plan.fills) if (field.kind !== "checkbox") trace.values.add(value);
    for (const fill of resumeFirst(plan.fills)) {
      const result = await session.fill(fill);
      if (result.ok) {
        filled.add(fill.field.key);
        continue;
      }
      noteFillError(fill.field, result.reason, trace);
      if (fill.field.required) {
        return { outcome: "needs_review", reason: withoutValues(`could not fill ${fill.field.label}: ${firstLine(result.reason)}`, trace) };
      }
    }
  }
}

/** Sites may autofill from the resume, so it goes in before the values that should overwrite that. */
function resumeFirst(fills: FieldFill[]): FieldFill[] {
  return [...fills.filter((f) => f.field.kind === "file"), ...fills.filter((f) => f.field.kind !== "file")];
}

async function lateBlocker(session: FormSession, trace: Trace): Promise<Ending | undefined> {
  const blocker = await session.blocker();
  return blocker && blockedEnding(blocker, trace);
}

function recordField<F extends FieldSpec>(field: F, plan: FillPlan<F>): RecordField {
  const { label, kind, required, options } = field;
  const base = { label, kind, required, options };
  const fill = plan.fills.find((f) => f.field === field);
  if (!fill) return { ...base, value: null, source: plan.missingRequired.includes(field) ? "missing" : "blank" };
  const { source, value } = fill;
  return {
    ...base,
    value: kind === "file" ? basename(value) : value,
    source: source.from === "profile" ? `profile:${source.key}` : `answers:${source.id}`,
  };
}

function noteFillError(field: FormField, fillError: string, trace: Trace): void {
  const recorded = trace.fields.get(field.key);
  if (recorded) trace.fields.set(field.key, { ...recorded, fillError });
}

function missingEnding(missing: FieldSpec[], trace: Trace): Ending {
  trace.missingRequired = missing.map((f) => f.label);
  return { outcome: "needs_review", reason: withoutValues(`required questions with no stored answer: ${labels(missing)}`, trace) };
}

function labels(fields: FieldSpec[]): string {
  return fields.map((f) => f.label || "(no label)").join("; ");
}

function blockedEnding({ kind, detail }: Blocker, trace: Trace): Ending {
  const reason = `${kind}: ${withoutValues(detail, trace)}`;
  return kind === "closed" ? { outcome: "closed", reason } : { outcome: "needs_review", reason, blocker: kind };
}

function submitEnding(result: SubmitResult, trace: Trace): Ending {
  switch (result.kind) {
    case "confirmed":
      return { outcome: "submitted" };
    case "rejected":
      return { outcome: "needs_review", reason: `form rejected: ${withoutValues(result.errors.join("; "), trace)}` };
    case "unconfirmed":
      return { outcome: "unconfirmed", reason: NOT_CONFIRMED };
    case "blocked":
      // submit() reports a blocker only when nothing was sent: before the click, or a CAPTCHA that held it back.
      return result.blocker.kind === "captcha"
        ? { outcome: "needs_review", reason: "CAPTCHA after submit", blocker: "captcha" }
        : blockedEnding(result.blocker, trace);
  }
}

/** For screenshots that only document an outcome already decided. */
async function tryScreenshot(session: FormSession, path: string): Promise<boolean> {
  try {
    await session.screenshot(path);
    return true;
  } catch {
    return false;
  }
}

function errorText(err: unknown, trace: Trace): string {
  return withoutValues(firstLine(err instanceof Error ? err.message : String(err)), trace);
}

/** Playwright puts its call log, which can hold the typed value, on the lines after the first. */
function firstLine(text: string): string {
  return text.trim().split(/\r?\n/, 1).join("");
}

/** Reasons are printed, so typed values and URL queries (a form sent by GET puts the values there) are cut out. */
function withoutValues(text: string, trace: Trace): string {
  const longestFirst = [...trace.values].sort((a, b) => b.length - a.length);
  return longestFirst.reduce(
    (out, value) => {
      const literal = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, "giu"), "[hidden]");
    },
    text.replace(/(https?:\/\/[^\s?#"'<>]*)[?#][^\s"'<>]*/gi, "$1"),
  );
}
