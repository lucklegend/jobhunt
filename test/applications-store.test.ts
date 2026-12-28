import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Job } from "../src/match/prefilter.js";
import { localDay, type ApplicationLog, type AttemptRow } from "../src/store/applications.js";
import { dedupeKey, JobStore } from "../src/store/db.js";

const job = (over: Partial<Job> = {}): Job => ({
  id: "acme:1", source: "greenhouse", url: "https://example.com/1", title: "Full Stack Developer", company: "Acme",
  location: "Remote", description: "Vue and Laravel", ...over,
});
const now = new Date("2026-12-24T17:30:00.000Z");
const day = "2026-12-25";
const jobKey = dedupeKey(job());

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jobhunt-applications-"));
  file = join(dir, "jobhunt.db");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs `work` on a second connection to the temp database. */
function withDb<T>(work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

/** Opens a store on `target`, always closing it so Windows can delete the file. */
function withStore(target: string, work: (store: JobStore) => void): void {
  const store = new JobStore(target);
  try {
    work(store);
  } finally {
    store.close();
  }
}

/** Runs `sql` in a write transaction on another thread, which commits 300 ms after this resolves. */
async function writeElsewhere(sql: string): Promise<{ done: Promise<unknown> }> {
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(workerData.file);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("BEGIN IMMEDIATE");
    db.exec(workerData.sql);
    parentPort.postMessage("locked");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, 300);`,
    { eval: true, workerData: { file, sql } },
  );
  const done = once(worker, "exit");
  await once(worker, "message");
  return { done };
}

function start(log: ApplicationLog, over: Partial<Pick<AttemptRow, "jobKey" | "mode" | "localDay">> = {}): number {
  return log.start({ jobKey, ats: "greenhouse", mode: "submit", localDay: day, now, ...over });
}

describe("applications migration", () => {
  // The schema before the applications table existed. Frozen here: do not update it with src/store/db.ts.
  const OLD_DDL = `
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
    CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status);`;

  function snapshot() {
    return withDb((db) => ({
      jobs: db.prepare("SELECT * FROM jobs").all(),
      jobsSchema: db.prepare("SELECT name, sql FROM sqlite_master WHERE tbl_name = 'jobs' ORDER BY name").all(),
      applicationsSchema: db.prepare("SELECT name, sql FROM sqlite_master WHERE tbl_name = 'applications' ORDER BY name").all(),
      applications: db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'applications'").all().length,
      version: db.prepare("PRAGMA user_version").get()?.user_version,
    }));
  }

  it("adds the table to an old database without touching its jobs, however often it runs", () => {
    withDb((db) => {
      db.exec(OLD_DDL);
      db.prepare("INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "acme|dev", "greenhouse", "acme:1", "https://example.com/1", "Dev \u00e9\u4e16", "Acme", "Remote", 1,
        '{"min": 1}', "line one\r\nline two", null, "2026-01-01T00:00:00.000Z", '{"pass":true,"reasons":[]}', null, "to_apply",
      );
    });
    const before = snapshot();
    expect(before).toMatchObject({ applications: 0, version: 0 });

    withStore(file, () => {});
    const migrated = snapshot();
    expect(migrated.jobs).toEqual(before.jobs);
    expect(migrated.jobsSchema).toEqual(before.jobsSchema);
    expect(migrated).toMatchObject({ applications: 1, version: 1 });

    withStore(file, (store) => start(store.applications(), { jobKey: "acme|dev" }));
    withStore(file, (store) => expect(store.applications().history("acme|dev")).toHaveLength(1));
    expect(snapshot()).toEqual(migrated);
  });

  it("does not lower a newer user_version", () => {
    withDb((db) => db.exec("PRAGMA user_version = 5"));
    withStore(file, () => {});
    expect(snapshot().version).toBe(5);
  });
});

describe("ApplicationLog", () => {
  it("closes the attempt and sets the job status together", () => {
    withStore(":memory:", (store) => {
      store.addJobs([job()]);
      const log = store.applications();
      const id = start(log);
      expect(log.history(jobKey)[0].outcome).toBe("started");
      log.markSubmitting(id, 100);
      expect(log.history(jobKey)[0].outcome).toBe("submitting");
      expect(store.counts()).toEqual({ new: 1 });

      const later = new Date("2026-12-24T17:31:00.000Z");
      log.finish(id, { outcome: "submitted", recordPath: "a.json", screenshotPath: "a.png", now: later, jobStatus: "applied" });
      expect(store.counts()).toEqual({ applied: 1 });
      expect(log.history(jobKey)).toEqual([{
        id, jobKey, ats: "greenhouse", mode: "submit", outcome: "submitted", localDay: day,
        startedAt: now.toISOString(), finishedAt: later.toISOString(), recordPath: "a.json", screenshotPath: "a.png",
      }]);
    });
  });

  it("changes nothing when the outcome is rejected", () => {
    withStore(":memory:", (store) => {
      store.addJobs([job()]);
      const log = store.applications();
      const id = start(log);
      const outcome = JSON.parse('"bogus"'); // untyped on purpose, to reach the CHECK constraint
      expect(() => log.finish(id, { outcome, now, jobStatus: "applied" })).toThrow(/CHECK/);
      expect(store.counts()).toEqual({ new: 1 });
      expect(log.history(jobKey)[0].outcome).toBe("started");
    });
  });

  it("rolls the attempt back when the job status cannot be written", () => {
    withStore(file, (store) => {
      store.addJobs([job()]);
      const log = store.applications();
      const id = start(log);
      log.markSubmitting(id, 100);
      withDb((db) => db.exec("CREATE TRIGGER locked BEFORE UPDATE ON jobs BEGIN SELECT RAISE(ABORT, 'jobs locked'); END"));
      expect(() => log.finish(id, { outcome: "submitted", now, jobStatus: "applied" })).toThrow(/jobs locked/);
      expect(log.history(jobKey)[0]).toMatchObject({ outcome: "submitting", finishedAt: undefined });

      // The failed transaction is closed, so the same call works once the cause is gone.
      withDb((db) => db.exec("DROP TRIGGER locked"));
      log.finish(id, { outcome: "submitted", now, jobStatus: "applied" });
      expect(store.counts()).toEqual({ applied: 1 });
    });
  });

  it("refuses attempts and jobs that do not exist", () => {
    withStore(":memory:", (store) => {
      const log = store.applications();
      expect(() => start(log)).toThrow(/FOREIGN KEY/);
      expect(() => log.markSubmitting(99, 100)).toThrow(/99/);
      expect(() => log.finish(99, { outcome: "filled", now, jobStatus: "to_apply" })).toThrow(/99/);
    });
  });

  it("counts only real submissions on the given day", () => {
    withStore(":memory:", (store) => {
      store.addJobs([job()]);
      const log = store.applications();
      const finish = (id: number, outcome: "submitted" | "unconfirmed" | "needs_review" | "closed" | "error" | "filled") =>
        log.finish(id, { outcome, now, jobStatus: "to_apply" });
      log.markSubmitting(start(log), 100);
      finish(start(log), "submitted");
      finish(start(log), "unconfirmed");
      expect(log.submittedOn(day)).toBe(3);

      start(log);
      finish(start(log), "needs_review");
      finish(start(log), "closed");
      finish(start(log), "error");
      finish(start(log, { mode: "dry_run" }), "filled");
      finish(start(log, { mode: "dry_run" }), "submitted");
      finish(start(log, { localDay: "2026-12-24" }), "submitted");
      expect(log.submittedOn(day)).toBe(3);
      expect(log.submittedOn("2026-12-24")).toBe(1);
      expect(log.submittedOn("2026-12-26")).toBe(0);
    });
  });

  it("returns one job's attempts in order", () => {
    withStore(":memory:", (store) => {
      const other = job({ id: "acme:2", title: "Data Analyst" });
      store.addJobs([job(), other]);
      const log = store.applications();
      const first = start(log, { mode: "dry_run" });
      start(log, { jobKey: dedupeKey(other) });
      const second = start(log);
      log.finish(first, { outcome: "error", reason: "timeout", now, jobStatus: "to_apply" });
      expect(log.history(jobKey).map((a) => [a.id, a.mode, a.outcome, a.reason])).toEqual([
        [first, "dry_run", "error", "timeout"],
        [second, "submit", "started", undefined],
      ]);
      expect(log.history("nobody|nothing")).toEqual([]);
    });
  });
});

describe("never submitting a posting twice", () => {
  const renamed = job({ title: "Full Stack Developer (Remote)" });
  const renamedKey = dedupeKey(renamed);

  it("keeps the history of a renamed posting, but not of other postings", () => {
    withStore(":memory:", (store) => {
      const sameIdElsewhere = job({ source: "lever", title: "Lever Developer" });
      const otherPosting = job({ id: "acme:2", title: "Data Analyst" });
      store.addJobs([job(), renamed, sameIdElsewhere, otherPosting]);
      const log = store.applications();
      const first = start(log);
      log.finish(first, { outcome: "submitted", now, jobStatus: "applied" });
      const second = start(log, { jobKey: renamedKey });
      for (const key of [jobKey, renamedKey]) {
        expect(log.history(key).map((a) => [a.id, a.jobKey])).toEqual([[first, jobKey], [second, renamedKey]]);
      }
      expect(log.history(dedupeKey(sameIdElsewhere))).toEqual([]);
      expect(log.history(dedupeKey(otherPosting))).toEqual([]);
    });
  });

  it.each(["error", "closed", "filled"] as const)("stores %s after markSubmitting as unconfirmed", (outcome) => {
    withStore(":memory:", (store) => {
      store.addJobs([job()]);
      const log = store.applications();
      const id = start(log);
      log.markSubmitting(id, 100);
      log.finish(id, { outcome, reason: "browser crashed", now, jobStatus: "to_apply" });
      expect(log.history(jobKey)[0]).toMatchObject({ outcome: "unconfirmed", reason: "browser crashed" });
      expect(store.counts()).toEqual({ needs_review: 1 });
      expect(log.submittedOn(day)).toBe(1);
    });
  });

  it.each([["submitted", 1], ["unconfirmed", 1], ["needs_review", 0]] as const)("keeps %s after markSubmitting", (outcome, counted) => {
    withStore(":memory:", (store) => {
      store.addJobs([job()]);
      const log = store.applications();
      const id = start(log);
      log.markSubmitting(id, 100);
      log.finish(id, { outcome, now, jobStatus: "needs_review" });
      expect(log.history(jobKey)[0].outcome).toBe(outcome);
      expect(log.submittedOn(day)).toBe(counted);
    });
  });

  it.each(["submitted", "unconfirmed"] as const)("refuses to overwrite a %s attempt", (outcome) => {
    withStore(":memory:", (store) => {
      store.addJobs([job()]);
      const log = store.applications();
      const id = start(log);
      log.finish(id, { outcome, now, jobStatus: "applied" });
      expect(() => log.finish(id, { outcome: "error", now, jobStatus: "to_apply" })).toThrow(`already ${outcome}`);
      expect(log.history(jobKey)[0].outcome).toBe(outcome);
      expect(store.counts()).toEqual({ applied: 1 });
    });
  });

  it.each(["submitting", "submitted", "unconfirmed"] as const)("refuses the click when another attempt on the posting is %s", (outcome) => {
    withStore(":memory:", (store) => {
      store.addJobs([job(), renamed]);
      const log = store.applications();
      const [earlier, sameKey, newKey] = [start(log), start(log), start(log, { jobKey: renamedKey })];
      if (outcome === "submitting") log.markSubmitting(earlier, 100);
      else log.finish(earlier, { outcome, now, jobStatus: "applied" });
      expect(() => log.markSubmitting(sameKey, 100)).toThrow(/already have submitted/);
      expect(() => log.markSubmitting(newKey, 100)).toThrow(/already have submitted/);
      expect(log.submittedOn(day)).toBe(1);
    });
  });

  it("allows the click after attempts that sent nothing", () => {
    withStore(":memory:", (store) => {
      store.addJobs([job()]);
      const log = store.applications();
      for (const outcome of ["needs_review", "error"] as const) log.finish(start(log), { outcome, now, jobStatus: "to_apply" });
      log.finish(start(log, { mode: "dry_run" }), { outcome: "filled", now, jobStatus: "to_apply" });
      const id = start(log);
      log.markSubmitting(id, 100);
      expect(log.submittedOn(day)).toBe(1);
    });
  });

  it("gives the last place under the cap to one of two runs", async () => {
    const store = new JobStore(file);
    try {
      const other = job({ id: "2", title: "Another role" });
      store.addJobs([job(), other]);
      const log = store.applications();
      const theirs = start(log);
      const ours = log.start({ jobKey: dedupeKey(other), ats: "greenhouse", mode: "submit", localDay: day, now });
      const run = await writeElsewhere(`UPDATE applications SET outcome = 'submitting' WHERE id = ${theirs}`);
      expect(() => log.markSubmitting(ours, 1)).toThrow(/daily cap/);
      await run.done;
      expect(log.submittedOn(day)).toBe(1);
      log.markSubmitting(ours, 2);
      expect(log.submittedOn(day)).toBe(2);
    } finally {
      store.close();
    }
  });

  it("sees a claim that another run is still writing", async () => {
    const store = new JobStore(file);
    try {
      store.addJobs([job()]);
      const log = store.applications();
      const [theirs, ours] = [start(log), start(log)];
      const other = await writeElsewhere(`UPDATE applications SET outcome = 'submitting' WHERE id = ${theirs}`);
      expect(() => log.markSubmitting(ours, 100)).toThrow(/already have submitted/);
      await other.done;
      expect(log.history(jobKey).map((a) => a.outcome)).toEqual(["submitting", "started"]);
    } finally {
      store.close();
    }
  });

  it("only submits a started submit-mode attempt", () => {
    withStore(":memory:", (store) => {
      store.addJobs([job()]);
      const log = store.applications();
      const dryRun = start(log, { mode: "dry_run" });
      expect(() => log.markSubmitting(dryRun, 100)).toThrow(/dry_run/);
      const finished = start(log);
      log.finish(finished, { outcome: "needs_review", now, jobStatus: "needs_review" });
      expect(() => log.markSubmitting(finished, 100)).toThrow(/needs_review/);
      const clicked = start(log);
      log.markSubmitting(clicked, 100);
      expect(() => log.markSubmitting(clicked, 100)).toThrow(/submitting/);
      expect(log.history(jobKey).map((a) => a.outcome)).toEqual(["started", "needs_review", "submitting"]);
    });
  });
});

describe("database errors", () => {
  it("reports the cause when SQLite has already rolled back by itself", () => {
    withStore(file, (store) => {
      store.addJobs([job()]);
      const log = store.applications();
      const id = start(log);
      withDb((db) => db.exec("CREATE TRIGGER full BEFORE UPDATE ON jobs BEGIN SELECT RAISE(ROLLBACK, 'disk is full'); END"));
      expect(() => log.finish(id, { outcome: "filled", now, jobStatus: "to_apply" })).toThrow(/disk is full/);
      expect(log.history(jobKey)[0].outcome).toBe("started");
    });
  });

  it("waits for another process's write instead of failing", async () => {
    const store = new JobStore(file);
    try {
      const other = await writeElsewhere("CREATE TABLE scratch (x)");
      expect(store.addJobs([job()])).toBe(1);
      await other.done;
    } finally {
      store.close();
    }
  });
});

describe("localDay", () => {
  it("uses the calendar day of the time zone", () => {
    expect(localDay(now, "Asia/Manila")).toBe("2026-12-25");
    expect(localDay(now, "UTC")).toBe("2026-12-24");
  });

  it("falls back to the machine's zone when the name is invalid", () => {
    const machine = localDay(now, Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(localDay(now, "Not/AZone")).toBe(machine);
    expect(localDay(now, "")).toBe(machine);
  });
});
