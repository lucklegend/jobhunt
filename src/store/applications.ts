import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ApplyMode, AttemptOutcome } from "../apply/types.js";
import type { JobStatus } from "./db.js";

export type AttemptRowOutcome = "started" | "submitting" | AttemptOutcome;

export interface AttemptRow {
  id: number;
  jobKey: string;
  ats: string;
  mode: ApplyMode;
  outcome: AttemptRowOutcome;
  reason?: string;
  localDay: string;
  startedAt: string;
  finishedAt?: string;
  recordPath?: string;
  screenshotPath?: string;
}

export interface ApplicationLog {
  start(a: Pick<AttemptRow, "jobKey" | "ats" | "mode" | "localDay"> & { now: Date }): number;
  /** Claims the posting right before the submit click. Throws, and so must stop the click, unless this is a started submit-mode attempt no other attempt may have submitted the posting, and fewer than `dailyCap` went out on the attempt's day. */
  markSubmitting(id: number, dailyCap: number): void;
  /**
   * One transaction: closes the attempt row and sets jobs.status. Throws if the attempt is already closed.
   * After markSubmitting the application may have gone out, so error, closed and filled are stored as unconfirmed, and the job as needs_review.
   */
  finish(id: number, r: { outcome: AttemptOutcome; reason?: string; recordPath?: string; screenshotPath?: string; now: Date; jobStatus: JobStatus }): void;
  /** submit-mode rows with outcome submitting | submitted | unconfirmed on that day. */
  submittedOn(localDay: string): number;
  /** Attempts on this job's posting, oldest first. Includes those made under another job key, from before the posting was renamed. */
  history(jobKey: string): AttemptRow[];
}

/** Attempts `a` on the posting of job `me`. A job key changes with the title; source and source_id do not. */
const SAME_POSTING = `
  applications a
  JOIN jobs j ON j.key = a.job_key
  JOIN jobs me ON me.source = j.source AND me.source_id = j.source_id`;

const CountSchema = z.object({ n: z.number() });

const RowSchema = z.object({
  id: z.number(),
  job_key: z.string(),
  ats: z.string(),
  mode: z.enum(["dry_run", "submit"]),
  outcome: z.enum(["started", "submitting", "filled", "submitted", "unconfirmed", "needs_review", "closed", "error"]),
  reason: z.string().nullable(),
  local_day: z.string(),
  started_at: z.string(),
  finished_at: z.string().nullable(),
  record_path: z.string().nullable(),
  screenshot_path: z.string().nullable(),
});

const StateSchema = RowSchema.pick({ job_key: true, mode: true, outcome: true, local_day: true });

/** Only adds to the database, so it is safe to run on every open. */
export function ensureApplicationsSchema(db: DatabaseSync): void {
  inTransaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS applications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_key TEXT NOT NULL REFERENCES jobs(key),
        ats TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('dry_run','submit')),
        outcome TEXT NOT NULL CHECK (outcome IN ('started','submitting','filled','submitted','unconfirmed','needs_review','closed','error')),
        reason TEXT,
        local_day TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        record_path TEXT,
        screenshot_path TEXT
      );
      CREATE INDEX IF NOT EXISTS applications_day ON applications(local_day, mode, outcome);
      CREATE INDEX IF NOT EXISTS applications_job ON applications(job_key);
    `);
    const { user_version } = z.object({ user_version: z.number() }).parse(db.prepare("PRAGMA user_version").get());
    if (user_version < 1) db.exec("PRAGMA user_version = 1");
  });
}

export function createApplicationLog(db: DatabaseSync): ApplicationLog {
  return {
    start(a) {
      const r = db
        .prepare("INSERT INTO applications (job_key, ats, mode, outcome, local_day, started_at) VALUES (?, ?, ?, 'started', ?, ?)")
        .run(a.jobKey, a.ats, a.mode, a.localDay, a.now.toISOString());
      return Number(r.lastInsertRowid);
    },

    markSubmitting(id, dailyCap) {
      inTransaction(db, () => {
        const attempt = attemptState(db, id);
        if (attempt.mode !== "submit" || attempt.outcome !== "started") {
          throw new Error(`Application attempt ${id} cannot be submitted: it is a ${attempt.mode} attempt in state ${attempt.outcome}`);
        }
        const others = db
          .prepare(`SELECT COUNT(*) AS n FROM ${SAME_POSTING} WHERE me.key = ? AND a.id <> ? AND a.mode = 'submit' AND a.outcome IN ('submitting', 'submitted', 'unconfirmed')`)
          .get(attempt.job_key, id);
        if (CountSchema.parse(others).n > 0) throw new Error("Another attempt may already have submitted this posting");
        // Counted under the write lock, so two runs cannot both take the last place.
        if (countSubmitted(db, attempt.local_day) >= dailyCap) throw new Error("the daily cap was reached before submitting");
        db.prepare("UPDATE applications SET outcome = 'submitting' WHERE id = ?").run(id);
      });
    },

    finish(id, r) {
      inTransaction(db, () => {
        const { job_key, outcome: current } = attemptState(db, id);
        if (current !== "started" && current !== "submitting") throw new Error(`Application attempt ${id} is already ${current}`);
        const maybeSent = current === "submitting" && (r.outcome === "error" || r.outcome === "closed" || r.outcome === "filled");
        db
          .prepare("UPDATE applications SET outcome = ?, reason = ?, finished_at = ?, record_path = ?, screenshot_path = ? WHERE id = ?")
          .run(maybeSent ? "unconfirmed" : r.outcome, r.reason ?? null, r.now.toISOString(), r.recordPath ?? null, r.screenshotPath ?? null, id);
        db.prepare("UPDATE jobs SET status = ? WHERE key = ?").run(maybeSent ? "needs_review" : r.jobStatus, job_key);
      });
    },

    submittedOn(day) {
      return countSubmitted(db, day);
    },

    history(jobKey) {
      return db.prepare(`SELECT a.* FROM ${SAME_POSTING} WHERE me.key = ? ORDER BY a.id`).all(jobKey).map(toAttemptRow);
    },
  };
}

/** YYYY-MM-DD in `timeZone`; falls back to the machine's zone if `timeZone` is not a valid IANA name. */
export function localDay(now: Date, timeZone: string): string {
  return dayFormat(timeZone).format(now);
}

function dayFormat(timeZone: string): Intl.DateTimeFormat {
  const options = { year: "numeric", month: "2-digit", day: "2-digit" } satisfies Intl.DateTimeFormatOptions;
  try {
    return new Intl.DateTimeFormat("en-CA", { ...options, timeZone });
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    return new Intl.DateTimeFormat("en-CA", { ...options, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  }
}

function countSubmitted(db: DatabaseSync, day: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM applications WHERE local_day = ? AND mode = 'submit' AND outcome IN ('submitting', 'submitted', 'unconfirmed')")
    .get(day);
  return CountSchema.parse(row).n;
}

function attemptState(db: DatabaseSync, id: number): z.infer<typeof StateSchema> {
  const row = db.prepare("SELECT job_key, mode, outcome, local_day FROM applications WHERE id = ?").get(id);
  if (!row) throw new Error(`No application attempt with id ${id}`);
  return StateSchema.parse(row);
}

function toAttemptRow(raw: unknown): AttemptRow {
  const r = RowSchema.parse(raw);
  return {
    id: r.id,
    jobKey: r.job_key,
    ats: r.ats,
    mode: r.mode,
    outcome: r.outcome,
    reason: r.reason ?? undefined,
    localDay: r.local_day,
    startedAt: r.started_at,
    finishedAt: r.finished_at ?? undefined,
    recordPath: r.record_path ?? undefined,
    screenshotPath: r.screenshot_path ?? undefined,
  };
}

/** Takes the write lock up front, so nothing `work` reads can change before it writes. */
function inTransaction(db: DatabaseSync, work: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    work();
    db.exec("COMMIT");
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // SQLite has already rolled back by itself, e.g. on a full disk. `e` is the cause worth reporting.
    }
    throw e;
  }
}
