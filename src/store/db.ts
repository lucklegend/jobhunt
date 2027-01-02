import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Job, PrefilterResult } from "../match/prefilter.js";
import type { Score } from "../score/score.js";
import { createApplicationLog, ensureApplicationsSchema, type ApplicationLog } from "./applications.js";

export type JobStatus = "new" | "skipped" | "to_apply" | "needs_review" | "applied" | "failed";

export interface StoredJob extends Job {
  key: string;
  firstSeen: string;
  prefilter?: PrefilterResult;
  score?: Score;
  status: JobStatus;
}

/** Same job posted on several boards collapses to one key: company + title. */
export function dedupeKey(job: Pick<Job, "company" | "title">): string {
  const n = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return `${n(job.company)}|${n(job.title)}`;
}

export class JobStore {
  private db: DatabaseSync;
  private log: ApplicationLog;

  constructor(file = process.env.JOBHUNT_DB ?? "data/jobhunt.db") {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    // apply and discover may run side by side: wait for the other's write instead of failing at once.
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        key TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        source_id TEXT NOT NULL,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        company TEXT NOT NULL,
        location TEXT NOT NULL,
        remote INTEGER,
        salary TEXT,
        description TEXT NOT NULL,
        posted_at TEXT,
        first_seen TEXT NOT NULL,
        prefilter TEXT,
        score TEXT,
        status TEXT NOT NULL DEFAULT 'new'
      );
      CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status);
    `);
    ensureApplicationsSchema(this.db);
    this.log = createApplicationLog(this.db);
  }

  /** Adds jobs not seen before. Returns how many were new. */
  addJobs(jobs: Job[]): number {
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO jobs (key, source, source_id, url, title, company, location, remote, salary, description, posted_at, first_seen)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const now = new Date().toISOString();
    let added = 0;
    this.db.exec("BEGIN");
    try {
      for (const j of jobs) {
        if (!j.title || !j.company || !j.url) continue;
        const r = insert.run(
          dedupeKey(j), j.source, j.id, j.url, j.title, j.company, j.location ?? "",
          j.remote === undefined ? null : j.remote ? 1 : 0,
          j.salary ? JSON.stringify(j.salary) : null, j.description ?? "", j.postedAt ?? null, now,
        );
        added += Number(r.changes);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return added;
  }

  setPrefilter(key: string, result: PrefilterResult): void {
    this.db
      .prepare("UPDATE jobs SET prefilter = ?, status = ? WHERE key = ?")
      .run(JSON.stringify(result), result.pass ? "new" : "skipped", key);
  }

  setScore(key: string, score: Score, status: JobStatus): void {
    this.db.prepare("UPDATE jobs SET score = ?, status = ? WHERE key = ?").run(JSON.stringify(score), status, key);
  }

  setStatus(key: string, status: JobStatus): void {
    this.db.prepare("UPDATE jobs SET status = ? WHERE key = ?").run(status, key);
  }

  /**
   * Sends saved jobs back through the filter and scoring, for when the rules or the checks change.
   * Leaves alone postings found closed and any that a real run tried to submit. Returns how many were reset.
   */
  resetForRecheck(): number {
    const r = this.db
      .prepare(`
        UPDATE jobs SET prefilter = NULL, score = NULL, status = 'new'
        WHERE status IN ('new', 'skipped', 'to_apply', 'needs_review') AND NOT EXISTS (
          SELECT 1 FROM applications a JOIN jobs j ON j.key = a.job_key
          WHERE j.source = jobs.source AND j.source_id = jobs.source_id AND (a.mode = 'submit' OR a.outcome = 'closed')
        )`)
      .run();
    return Number(r.changes);
  }

  /** Jobs never run through the prefilter. */
  unfiltered(): StoredJob[] {
    return this.query("SELECT * FROM jobs WHERE prefilter IS NULL");
  }

  /** Jobs that passed the prefilter but have no score yet, newest first. */
  unscored(limit: number): StoredJob[] {
    return this.query(
      "SELECT * FROM jobs WHERE status = 'new' AND prefilter IS NOT NULL AND score IS NULL ORDER BY COALESCE(posted_at, first_seen) DESC LIMIT ?",
      limit,
    );
  }

  byStatus(status: JobStatus, limit = 1000): StoredJob[] {
    return this.query("SELECT * FROM jobs WHERE status = ? ORDER BY COALESCE(posted_at, first_seen) DESC LIMIT ?", status, limit);
  }

  counts(): Record<string, number> {
    const rows = this.db.prepare("SELECT status, COUNT(*) AS n FROM jobs GROUP BY status").all() as { status: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  }

  /** Application attempts, on the same connection as the jobs. */
  applications(): ApplicationLog {
    return this.log;
  }

  close(): void {
    this.db.close();
  }

  private query(sql: string, ...params: (string | number)[]): StoredJob[] {
    return (this.db.prepare(sql).all(...params) as Record<string, any>[]).map((r) => ({
      key: r.key,
      id: r.source_id,
      source: r.source,
      url: r.url,
      title: r.title,
      company: r.company,
      location: r.location,
      remote: r.remote === null ? undefined : r.remote === 1,
      salary: r.salary ? JSON.parse(r.salary) : undefined,
      description: r.description,
      postedAt: r.posted_at ?? undefined,
      firstSeen: r.first_seen,
      prefilter: r.prefilter ? JSON.parse(r.prefilter) : undefined,
      score: r.score ? JSON.parse(r.score) : undefined,
      status: r.status,
    }));
  }
}
