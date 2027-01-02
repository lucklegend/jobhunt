import { beforeEach, describe, expect, it, vi } from "vitest";
import { runApply, type RunDeps } from "../src/apply/run.js";
import type { ApplyOneFn, AtsAdapter, AtsName, AttemptOutcome, AttemptResult } from "../src/apply/types.js";
import type { ApplicationLog } from "../src/store/applications.js";
import { dedupeKey, JobStore, type JobStatus } from "../src/store/db.js";

const COMPANY = "Acme";
const DAY = "2026-12-25";
const YESTERDAY = "2026-12-24";
const NOW = new Date("2026-12-24T17:30:00.000Z"); // already the 25th in Manila

let store: JobStore;
let log: ApplicationLog;
beforeEach(() => {
  store = new JobStore(":memory:");
  log = store.applications();
});

const keyOf = (title: string) => dedupeKey({ company: COMPANY, title });

function addJob(title: string, over: { source?: string; fit?: number } = {}): string {
  const { source = "greenhouse", fit = 50 } = over;
  store.addJobs([
    { id: `acme:${title}`, source, url: "https://example.com", title, company: COMPANY, location: "Remote", description: "" },
  ]);
  const key = keyOf(title);
  store.setScore(key, { level: "qualified", fit, matchedSkills: [], missingSkills: [], summary: "", concerns: [] }, "to_apply");
  return key;
}

/** Adds jobs that run in the order given. */
function addJobs(count: number, source?: string): string[] {
  return Array.from({ length: count }, (_, i) => addJob(`${source ?? "job"} ${i}`, { source, fit: 90 - i }));
}

function addAttempt(jobKey: string, outcome: AttemptOutcome | "submitting", over: { mode?: "dry_run" | "submit"; localDay?: string } = {}): void {
  const id = log.start({ jobKey, ats: "greenhouse", mode: over.mode ?? "submit", localDay: over.localDay ?? DAY, now: NOW });
  if (outcome === "submitting") log.markSubmitting(id, 100);
  else log.finish(id, { outcome, now: NOW, jobStatus: "to_apply" });
}

/** A job that was sent earlier and is no longer in to_apply. */
function addSent(title: string, localDay: string): void {
  const key = addJob(title);
  addAttempt(key, "submitted", { localDay });
  store.setStatus(key, "applied");
}

function adapter(name: AtsName): AtsAdapter {
  const unused = () => {
    throw new Error("the run loop must not use the adapter");
  };
  return {
    name, hosts: [], formUrl: unused, preflight: unused, reachForm: unused,
    profileKeyFor: unused, submitButton: unused, isConfirmed: unused,
  };
}

/** Behaves like the real pipeline: marks the row before reporting a submission. */
const submits: ApplyOneFn = async (_job, _adapter, ctx) => {
  ctx.markSubmitting();
  return { outcome: "submitted" };
};

function returns(result: AttemptResult): ApplyOneFn {
  return async () => result;
}

function setup(applyOneImpl: ApplyOneFn, over: Partial<RunDeps> = {}) {
  const applyOne = vi.fn(applyOneImpl);
  const sleeps: number[] = [];
  const lines: string[] = [];
  const deps = {
    jobs: store, log, adapters: [adapter("greenhouse"), adapter("lever"), adapter("ashby")], applyOne,
    mode: "submit", dailyCap: 100, timeZone: "Asia/Manila",
    now: () => NOW,
    sleep: async (ms) => void sleeps.push(ms),
    random: () => 0.5,
    print: (line) => void lines.push(line),
    aborted: () => false,
    ...over,
  } satisfies RunDeps;
  return { run: () => runApply(deps), sleeps, lines, tried: () => applyOne.mock.calls.map(([job]) => job.key) };
}

function statusOf(key: string): JobStatus | undefined {
  const all: JobStatus[] = ["new", "skipped", "to_apply", "needs_review", "applied", "failed"];
  return all.find((s) => store.byStatus(s).some((j) => j.key === key));
}

const lastAttempt = (key: string) => log.history(key).at(-1);

describe("daily cap", () => {
  it("sends only what is left of today's cap, ignoring yesterday", async () => {
    addSent("sent today", DAY);
    addSent("sent yesterday", YESTERDAY);
    const keys = addJobs(5);
    const { run, tried } = setup(submits, { dailyCap: 3 });
    const summary = await run();
    expect(tried()).toEqual(keys.slice(0, 2));
    expect(summary).toEqual({ attempted: 2, byOutcome: { submitted: 2 }, submittedToday: 3, remainingCap: 0, stoppedAts: [] });
  });

  it("does nothing when the cap is already used up", async () => {
    addSent("sent", DAY);
    addJobs(2);
    const { run, tried, lines } = setup(submits, { dailyCap: 1, limit: 5 });
    expect(await run()).toMatchObject({ attempted: 0, submittedToday: 1, remainingCap: 0 });
    expect(tried()).toEqual([]);
    expect(lines).toEqual(["Daily cap reached"]);
  });

  it.each([[2, 2], [50, 4], [0, 0], [-1, 0], [Number.NaN, 0]])("with --limit %s and a cap of 4 attempts %s", async (limit, expected) => {
    addJobs(6);
    const { run, tried } = setup(submits, { limit, dailyCap: 4 });
    await run();
    expect(tried()).toHaveLength(expected);
  });

  it("counts unconfirmed submissions", async () => {
    addJobs(3);
    const { run, tried } = setup(async (_job, _adapter, ctx) => {
      ctx.markSubmitting();
      return { outcome: "unconfirmed" };
    }, { dailyCap: 2 });
    expect(await run()).toMatchObject({ submittedToday: 2, remainingCap: 0 });
    expect(tried()).toHaveLength(2);
  });

  it("stops when another run uses up the cap in the meantime", async () => {
    addJobs(3);
    const other = addJob("other run", { source: "remotive" });
    const { run, tried, lines } = setup(submits, { dailyCap: 2, sleep: async () => addAttempt(other, "submitting") });
    await run();
    expect(tried()).toHaveLength(1);
    expect(lines.at(-1)).toBe("Daily cap reached");
  });

  it("refuses the click when another run used up the cap while the form was being filled", async () => {
    const [key] = addJobs(1);
    const other = addJob("other run", { source: "remotive" });
    const { run } = setup(async (job, ats, ctx) => {
      addAttempt(other, "submitting");
      return submits(job, ats, ctx);
    }, { dailyCap: 1 });
    expect(await run()).toMatchObject({ byOutcome: { error: 1 }, submittedToday: 1 });
    expect(lastAttempt(key)).toMatchObject({ outcome: "error", reason: "the daily cap was reached before submitting" });
  });

  it("does not limit dry runs, which stop at 10 by default", async () => {
    addSent("sent", DAY);
    addJobs(12);
    const { run, tried } = setup(returns({ outcome: "filled" }), { mode: "dry_run", dailyCap: 1 });
    expect(await run()).toMatchObject({ attempted: 10, byOutcome: { filled: 10 }, submittedToday: 1 });
    expect(tried()).toHaveLength(10);
  });
});

describe("never submitting twice", () => {
  it.each([
    ["submitting", "needs_review", "an earlier submission may have gone through"],
    ["unconfirmed", "needs_review", "an earlier submission may have gone through"],
    ["submitted", "applied", "already submitted"],
  ] as const)("settles a job with an earlier %s row as %s", async (outcome, status, reason) => {
    const key = addJob("sent before");
    addAttempt(key, outcome, { localDay: YESTERDAY });
    const { run, tried } = setup(submits);
    expect(await run()).toMatchObject({ attempted: 0, submittedToday: 0 });
    expect(tried()).toEqual([]);
    expect(statusOf(key)).toBe(status);
    expect(lastAttempt(key)).toMatchObject({ outcome: "needs_review", reason });
  });

  it("submits a posting once, however often it is renamed", async () => {
    const titles = ["Dev", "Dev (Remote)", "Senior Dev", "Dev II"];
    const tried: string[] = [];
    for (const title of titles) {
      store.addJobs([
        { id: "acme:1", source: "greenhouse", url: "https://example.com", title, company: COMPANY, location: "Remote", description: "" },
      ]);
      store.setStatus(keyOf(title), "to_apply");
      const { run, tried: triedNow } = setup(submits);
      await run();
      tried.push(...triedNow());
    }
    expect(tried).toEqual([keyOf("Dev")]);
    expect(log.submittedOn(DAY)).toBe(1);
    expect(titles.map((title) => statusOf(keyOf(title)))).toEqual(["applied", "applied", "applied", "applied"]);
  });

  it("also applies to --job and to dry runs", async () => {
    const key = addJob("sent before");
    addAttempt(key, "submitting");
    const { run, tried } = setup(returns({ outcome: "filled" }), { mode: "dry_run", jobKey: key });
    await run();
    expect(tried()).toEqual([]);
    expect(statusOf(key)).toBe("needs_review");
  });

  it("refuses the click when another run submitted the job while the form was being filled", async () => {
    const [key] = addJobs(1);
    let clicked = false;
    const { run } = setup(async (_job, _adapter, ctx) => {
      addAttempt(key, "submitted");
      ctx.markSubmitting();
      clicked = true;
      return { outcome: "submitted" };
    });
    await run();
    expect(clicked).toBe(false);
    expect(log.submittedOn(DAY)).toBe(1);
  });

  it.each<[string, () => AttemptResult]>([
    ["throws", () => { throw new Error("browser crashed"); }],
    ["reports an error", () => ({ outcome: "error", reason: "browser crashed" })],
  ])("keeps the submission when applyOne %s after markSubmitting", async (_name, end) => {
    const [key] = addJobs(1);
    const applyOne: ApplyOneFn = async (_job, _adapter, ctx) => {
      ctx.markSubmitting();
      return end();
    };
    expect(await setup(applyOne).run()).toMatchObject({ byOutcome: { unconfirmed: 1 }, submittedToday: 1 });
    expect(statusOf(key)).toBe("needs_review");
    expect(lastAttempt(key)).toMatchObject({
      outcome: "unconfirmed",
      reason: "stopped while submitting (browser crashed); check your email before applying again",
    });

    store.setStatus(key, "to_apply");
    const second = setup(submits);
    await second.run();
    expect(second.tried()).toEqual([]);
  });

  it.each(["filled", "closed"] as const)("does not believe %s after markSubmitting", async (outcome) => {
    const [key] = addJobs(1);
    await setup(async (_job, _adapter, ctx) => {
      ctx.markSubmitting();
      return { outcome };
    }).run();
    expect(lastAttempt(key)?.outcome).toBe("unconfirmed");
    expect(statusOf(key)).toBe("needs_review");
  });

  it("leaves a form the site rejected as needs_review, outside the cap", async () => {
    const [key] = addJobs(1);
    const { run } = setup(async (_job, _adapter, ctx) => {
      ctx.markSubmitting();
      return { outcome: "needs_review", reason: "form rejected: Phone is required" };
    });
    expect(await run()).toMatchObject({ byOutcome: { needs_review: 1 }, submittedToday: 0 });
    expect(statusOf(key)).toBe("needs_review");
  });
});

describe("statuses", () => {
  it.each([
    ["filled", "to_apply"],
    ["submitted", "applied"],
    ["unconfirmed", "needs_review"],
    ["needs_review", "needs_review"],
    ["closed", "skipped"],
    ["error", "to_apply"],
  ] as const)("%s leaves the job %s", async (outcome, status) => {
    const [key] = addJobs(1);
    await setup(returns({ outcome, reason: "why", recordPath: "r.json", screenshotPath: "s.png" })).run();
    expect(statusOf(key)).toBe(status);
    expect(lastAttempt(key)).toMatchObject({ outcome, reason: "why", recordPath: "r.json", screenshotPath: "s.png", localDay: DAY });
  });

  it("fails a job on its second error, and closes the row when applyOne throws", async () => {
    const [key] = addJobs(1);
    const { run } = setup(async () => {
      throw new Error("boom");
    });
    await run();
    expect(statusOf(key)).toBe("to_apply");
    await run();
    expect(statusOf(key)).toBe("failed");
    expect(log.history(key).map((r) => [r.outcome, r.reason])).toEqual([["error", "boom"], ["error", "boom"]]);
  });
});

describe("circuit breaker", () => {
  it("stops an ATS after one captcha, but not the others", async () => {
    const [first] = addJobs(3, "greenhouse");
    const lever = addJobs(2, "lever");
    const { run, tried } = setup(async (_job, ats) =>
      ats.name === "greenhouse" ? { outcome: "needs_review", blocker: "captcha" } : { outcome: "filled" });
    expect((await run()).stoppedAts).toEqual(["greenhouse"]);
    expect([...tried()].sort()).toEqual([first, ...lever].sort());
  });

  it("stops an ATS after 3 errors or unexpected pages in a row", async () => {
    addJobs(5);
    const results: AttemptResult[] = [{ outcome: "error" }, { outcome: "needs_review", blocker: "unexpected" }, { outcome: "error" }];
    let i = 0;
    const { run, tried } = setup(async () => results[i++]);
    expect((await run()).stoppedAts).toEqual(["greenhouse"]);
    expect(tried()).toHaveLength(3);
  });

  it("starts counting again after a normal result", async () => {
    addJobs(5);
    let i = 0;
    const { run, tried } = setup(async () => ({ outcome: i++ === 2 ? "closed" : "error" }));
    expect((await run()).stoppedAts).toEqual([]);
    expect(tried()).toHaveLength(5);
  });

  it("counts attempts that died while submitting", async () => {
    addJobs(5);
    const { run } = setup(async (_job, _adapter, ctx) => {
      ctx.markSubmitting();
      throw new Error("browser crashed");
    });
    expect(await run()).toMatchObject({ attempted: 3, stoppedAts: ["greenhouse"] });
  });
});

describe("pacing", () => {
  it.each([
    ["submit", 0, 45_000],
    ["submit", 1, 120_000],
    ["dry_run", 0, 10_000],
    ["dry_run", 1, 30_000],
  ] as const)("in %s mode with random %s waits %s ms between jobs, not after the last", async (mode, random, ms) => {
    addJobs(3);
    const { run, sleeps } = setup(returns({ outcome: "needs_review" }), { mode, random: () => random });
    await run();
    expect(sleeps).toEqual([ms, ms]);
  });

  it("waits 2 s after a job that opened no page", async () => {
    addJobs(2);
    const { run, sleeps } = setup(returns({ outcome: "closed", openedPage: false }));
    await run();
    expect(sleeps).toEqual([2_000]);
  });

  it("does not wait when the limit or a stopped ATS ends the run", async () => {
    addJobs(3);
    const limited = setup(returns({ outcome: "filled" }), { limit: 1 });
    await limited.run();
    const blocked = setup(returns({ outcome: "needs_review", blocker: "captcha" }));
    await blocked.run();
    expect([...limited.sleeps, ...blocked.sleeps]).toEqual([]);
  });

  it("stops between jobs when aborted during a job, without waiting", async () => {
    addJobs(3);
    let aborted = false;
    const { run, tried, sleeps } = setup(async () => {
      aborted = true;
      return { outcome: "filled" };
    }, { aborted: () => aborted });
    await run();
    expect(tried()).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("stops when aborted during the wait", async () => {
    addJobs(3);
    let aborted = false;
    const { run, tried } = setup(returns({ outcome: "filled" }), { aborted: () => aborted, sleep: async () => { aborted = true; } });
    await run();
    expect(tried()).toHaveLength(1);
  });
});

describe("selection", () => {
  it("ignores other sources and other statuses, and runs in order of fit", async () => {
    const low = addJob("low", { fit: 60 });
    const high = addJob("high", { fit: 95, source: "lever" });
    const mid = addJob("mid", { fit: 80, source: "ashby" });
    addJob("remote board", { fit: 99, source: "remotive" });
    store.setStatus(addJob("reviewed", { fit: 99 }), "needs_review");
    const { run, tried } = setup(submits);
    await run();
    expect(tried()).toEqual([high, mid, low]);
  });

  it("asks the store for every to_apply job, not its default page", async () => {
    addJobs(3);
    const byStatus = vi.fn(store.byStatus.bind(store));
    await setup(submits, { jobs: { byStatus } }).run();
    expect(byStatus).toHaveBeenCalledWith("to_apply", -1);
  });

  it("limits the run to --job", async () => {
    const [, second] = addJobs(3);
    const { run, tried } = setup(submits, { jobKey: second });
    await run();
    expect(tried()).toEqual([second]);
  });

  it("says so when --job is unknown", async () => {
    addJobs(1);
    const { run, tried, lines } = setup(submits, { jobKey: "nope\u001b[31m" });
    expect(await run()).toMatchObject({ attempted: 0 });
    expect(tried()).toEqual([]);
    expect(lines).toEqual(['No to_apply job with key "nope [31m" on greenhouse, lever, ashby']);
  });

  it("skips jobs a dry run already filled, unless --job names one", async () => {
    const [filled, fresh] = addJobs(2);
    addAttempt(filled, "filled", { mode: "dry_run" });
    const all = setup(returns({ outcome: "filled" }), { mode: "dry_run" });
    await all.run();
    expect(all.tried()).toEqual([fresh]);
    const named = setup(returns({ outcome: "filled" }), { mode: "dry_run", jobKey: filled });
    await named.run();
    expect(named.tried()).toEqual([filled]);
  });

  it("still submits a job that was only filled in a dry run", async () => {
    const [key] = addJobs(1);
    addAttempt(key, "filled", { mode: "dry_run" });
    const { run, tried } = setup(submits);
    await run();
    expect(tried()).toEqual([key]);
  });
});

it("prints one line per job with control characters removed", async () => {
  addJob("Dev\u001b[2J");
  const { run, lines } = setup(returns({ outcome: "needs_review", reason: "line one\nline two" }));
  await run();
  expect(lines).toEqual(["[needs_review] Dev [2J @ Acme: line one line two"]);
});
