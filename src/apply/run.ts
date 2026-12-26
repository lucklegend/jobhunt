import { localDay, type ApplicationLog, type AttemptRow } from "../store/applications.js";
import type { JobStatus, JobStore, StoredJob } from "../store/db.js";
import { safeText } from "./artifacts.js";
import type { ApplyMode, ApplyOneFn, AtsAdapter, AtsName, AttemptOutcome, AttemptResult } from "./types.js";

export interface RunDeps {
  jobs: Pick<JobStore, "byStatus">;
  log: ApplicationLog;
  adapters: AtsAdapter[];
  applyOne: ApplyOneFn;
  mode: ApplyMode;
  limit?: number;
  jobKey?: string;
  dailyCap: number;
  timeZone: string;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  print: (line: string) => void;
  aborted: () => boolean;
}

export interface RunSummary {
  /** Jobs handed to applyOne; jobs settled from their history alone are not counted. */
  attempted: number;
  byOutcome: Partial<Record<AttemptOutcome, number>>;
  submittedToday: number;
  remainingCap: number;
  stoppedAts: AtsName[];
}

interface Candidate {
  job: StoredJob;
  adapter: AtsAdapter;
}

const DRY_RUN_LIMIT = 10;
const MAX_TROUBLE_IN_A_ROW = 3;
const PREFLIGHT_WAIT_MS = 2_000;
const PAGE_WAIT_MS = {
  submit: { min: 45_000, max: 120_000 },
  dry_run: { min: 10_000, max: 30_000 },
} satisfies Record<ApplyMode, { min: number; max: number }>;

/** Works through the to_apply jobs one at a time, within the daily cap. */
export async function runApply(deps: RunDeps): Promise<RunSummary> {
  const { log, mode, print } = deps;
  const byOutcome: RunSummary["byOutcome"] = {};
  const breaker = createBreaker();
  let attempted = 0;

  function summary(): RunSummary {
    const submittedToday = log.submittedOn(today(deps));
    return {
      attempted,
      byOutcome,
      submittedToday,
      remainingCap: Math.max(0, deps.dailyCap - submittedToday),
      stoppedAts: breaker.stopped(),
    };
  }

  const remaining = deps.dailyCap - log.submittedOn(today(deps));
  if (mode === "submit" && remaining <= 0) {
    print("Daily cap reached");
    return summary();
  }
  const maxAttempts = mode === "submit" ? Math.min(deps.limit ?? remaining, remaining) : (deps.limit ?? DRY_RUN_LIMIT);

  const candidates = selectCandidates(deps);
  if (deps.jobKey !== undefined && candidates.length === 0) {
    print(safeText(`No to_apply job with key "${deps.jobKey}" on ${deps.adapters.map((a) => a.name).join(", ")}`));
  }

  let waitMs = 0;
  for (const { job, adapter } of candidates) {
    // Phrased so that a NaN limit attempts nothing rather than everything.
    if (!(attempted < maxAttempts) || deps.aborted()) break;
    if (breaker.isStopped(adapter.name)) continue;

    const history = log.history(job.key);
    const sent = earlierSubmission(history);
    if (sent) {
      settleAlreadySent(deps, job, sent);
      continue;
    }
    if (mode === "dry_run" && deps.jobKey === undefined && history.some(isFilledDryRun)) continue;

    // Waiting before the next attempt, not after the last one, leaves no wait at the end of the run.
    if (waitMs > 0) {
      await deps.sleep(waitMs);
      if (deps.aborted()) break;
    }
    // Asked again for every job: another run may be submitting too, and the day can change during this one.
    if (mode === "submit" && log.submittedOn(today(deps)) >= deps.dailyCap) {
      print("Daily cap reached");
      break;
    }

    const result = await attempt(deps, job, adapter);
    attempted++;
    byOutcome[result.outcome] = (byOutcome[result.outcome] ?? 0) + 1;
    print(jobLine(job, result));
    breaker.record(adapter.name, result);
    waitMs = waitAfter(result, mode, deps.random);
  }
  return summary();
}

function today(deps: Pick<RunDeps, "now" | "timeZone">): string {
  return localDay(deps.now(), deps.timeZone);
}

/** Jobs an adapter can handle, best fit first. The sort is stable, so byStatus's newest-first order breaks ties. */
function selectCandidates({ jobs, adapters, jobKey }: RunDeps): Candidate[] {
  // SQLite reads a negative LIMIT as "no limit"; the default would cut off jobs before they are sorted by fit.
  return jobs
    .byStatus("to_apply", -1)
    .filter((job) => jobKey === undefined || job.key === jobKey)
    .flatMap((job) => {
      const adapter = adapters.find((a) => a.name === job.source);
      return adapter ? [{ job, adapter }] : [];
    })
    .sort((a, b) => (b.job.score?.fit ?? -1) - (a.job.score?.fit ?? -1));
}

/** Whether an earlier real run sent this job ("submitted") or may have ("unclear"). */
function earlierSubmission(history: AttemptRow[]): "submitted" | "unclear" | undefined {
  const real = history.filter((r) => r.mode === "submit");
  if (real.some((r) => r.outcome === "submitted")) return "submitted";
  if (real.some((r) => r.outcome === "submitting" || r.outcome === "unconfirmed")) return "unclear";
  return undefined;
}

function isFilledDryRun(r: AttemptRow): boolean {
  return r.mode === "dry_run" && r.outcome === "filled";
}

/** Moves the job out of to_apply without loading a page. The needs_review row does not count toward the cap. */
function settleAlreadySent(deps: RunDeps, job: StoredJob, sent: "submitted" | "unclear"): void {
  const { log, mode, now } = deps;
  const result = {
    outcome: "needs_review",
    reason: sent === "submitted" ? "already submitted" : "an earlier submission may have gone through",
  } satisfies AttemptResult;
  const id = log.start({ jobKey: job.key, ats: job.source, mode, localDay: today(deps), now: now() });
  log.finish(id, { ...result, now: now(), jobStatus: sent === "submitted" ? "applied" : "needs_review" });
  deps.print(jobLine(job, result));
}

/** One applyOne call between log.start and log.finish. */
async function attempt(deps: RunDeps, job: StoredJob, adapter: AtsAdapter): Promise<AttemptResult> {
  const { log, mode, now } = deps;
  const day = today(deps);
  const attemptId = log.start({ jobKey: job.key, ats: adapter.name, mode, localDay: day, now: now() });
  let submitting = false;

  // The last stop before the click. Throwing here keeps applyOne from submitting.
  function markSubmitting(): void {
    if (earlierSubmission(log.history(job.key))) throw new Error("this job was already submitted");
    if (log.submittedOn(day) >= deps.dailyCap) throw new Error("the daily cap was reached before submitting");
    log.markSubmitting(attemptId);
    submitting = true;
  }

  let result: AttemptResult;
  try {
    result = await deps.applyOne(job, adapter, { attemptId, localDay: day, markSubmitting });
  } catch (err) {
    result = { outcome: "error", reason: safeText(err instanceof Error ? err.message : String(err)) };
  }
  if (submitting) result = keepSubmission(result);

  log.finish(attemptId, {
    outcome: result.outcome,
    reason: result.reason,
    recordPath: result.recordPath,
    screenshotPath: result.screenshotPath,
    now: now(),
    jobStatus: statusAfter(result.outcome, log.history(job.key)),
  });
  return result;
}

/**
 * Once submitting has begun, the application may have gone out. An outcome that says otherwise would free the job
 * for a second submission and drop this one from the cap, so it becomes unconfirmed.
 */
function keepSubmission(result: AttemptResult): AttemptResult {
  if (result.outcome === "submitted" || result.outcome === "unconfirmed" || result.outcome === "needs_review") return result;
  const detail = result.reason ? ` (${result.reason})` : "";
  return {
    ...result,
    outcome: "unconfirmed",
    reason: `stopped while submitting${detail}; check your email before applying again`,
    // Still counts as trouble for the circuit breaker.
    blocker: result.blocker ?? "unexpected",
  };
}

function statusAfter(outcome: AttemptOutcome, history: AttemptRow[]): JobStatus {
  switch (outcome) {
    case "filled":
      return "to_apply";
    case "submitted":
      return "applied";
    case "unconfirmed":
    case "needs_review":
      return "needs_review";
    case "closed":
      return "skipped";
    case "error":
      return history.some((r) => r.outcome === "error") ? "failed" : "to_apply";
  }
}

/** Stops an ATS for the rest of the run after one CAPTCHA, or after several errors or unexpected pages in a row. */
function createBreaker() {
  const stopped = new Set<AtsName>();
  const inARow = new Map<AtsName, number>();
  return {
    record(ats: AtsName, result: AttemptResult): void {
      const trouble = result.outcome === "error" || result.blocker === "unexpected";
      const count = trouble ? (inARow.get(ats) ?? 0) + 1 : 0;
      inARow.set(ats, count);
      if (result.blocker === "captcha" || count >= MAX_TROUBLE_IN_A_ROW) stopped.add(ats);
    },
    isStopped: (ats: AtsName) => stopped.has(ats),
    stopped: () => [...stopped],
  };
}

function waitAfter(result: AttemptResult, mode: ApplyMode, random: () => number): number {
  if (result.openedPage === false) return PREFLIGHT_WAIT_MS;
  const { min, max } = PAGE_WAIT_MS[mode];
  return min + random() * (max - min);
}

function jobLine(job: StoredJob, result: AttemptResult): string {
  const reason = result.reason ? `: ${result.reason}` : "";
  return safeText(`[${result.outcome}] ${job.title} @ ${job.company}${reason}`);
}
