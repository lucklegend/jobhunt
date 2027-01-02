import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import answersJson from "../examples/answers.example.json" with { type: "json" };
import profileJson from "../examples/profile.example.json" with { type: "json" };
import { createApplyOne, type ApplyOneDeps } from "../src/apply/apply-one.js";
import { artifactPaths, writeRecord } from "../src/apply/artifacts.js";
import type { ApplyMode, AtsAdapter, Blocker, FormField, FormSession } from "../src/apply/types.js";
import { AnswersSchema, ProfileSchema } from "../src/profile/schema.js";
import type { StoredJob } from "../src/store/db.js";

const profile = ProfileSchema.parse(profileJson);
const answers = AnswersSchema.parse(answersJson);

const job: StoredJob = {
  key: "acme|web developer", id: "acme:1", source: "lever", url: "https://example.com/1", title: "Web Developer",
  company: "Acme", location: "Remote", description: "", firstSeen: "2026-12-25T00:00:00.000Z", status: "to_apply",
};

function field(key: string, label: string, over: Partial<FormField> = {}): FormField {
  return { key, label, kind: "text", required: true, options: [], ...over };
}

const email = field("f1", "Email", { kind: "email" });
const nickname = field("f2", "Nickname", { required: false });
const github = field("f3", "GitHub", { required: false });
const resume = field("f4", "Resume", { kind: "file" });
const essay = field("f5", "Why do you want to work here?", { kind: "textarea" });
const standard = [email, nickname, github, resume];

let dir: string;
let calls: string[];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "jobhunt-apply-one-"));
  calls = [];
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function fakeSession(over: Partial<FormSession> = {}): FormSession {
  return {
    url: () => "https://jobs.lever.co/acme/1/apply",
    blocker: async () => undefined,
    readFields: async () => standard,
    async fill({ field: f }) {
      calls.push(`fill ${f.label}`);
      return { ok: true };
    },
    async screenshot(path) {
      calls.push(path.endsWith(".confirm.png") ? "confirmation" : "screenshot");
    },
    async submit() {
      calls.push("submit");
      return { kind: "confirmed" };
    },
    blockedRequests: () => [],
    async close() {
      calls.push("close");
    },
    ...over,
  };
}

interface Options {
  mode?: ApplyMode;
  session?: Partial<FormSession>;
  adapter?: Partial<AtsAdapter>;
  deps?: Partial<ApplyOneDeps>;
  markSubmitting?: () => void;
}

function run({ mode = "dry_run", session, adapter, deps, markSubmitting }: Options = {}) {
  const fakeAdapter: AtsAdapter = {
    name: "lever",
    hosts: ["jobs.lever.co"],
    formUrl: () => "https://jobs.lever.co/acme/1/apply",
    preflight: async () => ({ kind: "open" }),
    reachForm: async () => undefined,
    profileKeyFor: () => undefined,
    submitButton: () => {
      throw new Error("not used");
    },
    isConfirmed: async () => false,
    ...adapter,
  };
  const applyOne = createApplyOne({
    mode, profile, answers, resumePath: join(dir, "resume.pdf"), dataDir: dir,
    async openSession() {
      calls.push("open");
      return { kind: "session", session: fakeSession(session) };
    },
    writeRecord, artifactPaths,
    now: () => new Date("2026-12-25T01:00:00.000Z"),
    ...deps,
  });
  return applyOne(job, fakeAdapter, {
    attemptId: 7,
    localDay: "2026-12-25",
    markSubmitting() {
      calls.push("mark");
      markSubmitting?.();
    },
  });
}

async function readRecord(path: string | undefined): Promise<unknown> {
  return JSON.parse(await readFile(path ?? "no record path", "utf8"));
}

function readsInTurn(...reads: FormField[][]): () => Promise<FormField[]> {
  let i = 0;
  return async () => reads[Math.min(i++, reads.length - 1)] ?? [];
}

describe("before the form", () => {
  it("needs review when no form URL can be built", async () => {
    expect(await run({ adapter: { formUrl: () => undefined } })).toMatchObject({
      outcome: "needs_review", reason: "could not build a form URL", openedPage: false,
    });
    expect(calls).toEqual([]);
  });

  it("settles a closed job without opening a page", async () => {
    expect(await run({ adapter: { preflight: async () => ({ kind: "closed" }) } })).toMatchObject({ outcome: "closed", openedPage: false });
    expect(calls).toEqual([]);
  });

  it("settles a pre-flight question with no answer without opening a page", async () => {
    const result = await run({ adapter: { preflight: async () => ({ kind: "open", fields: [email, essay] }) } });
    expect(result).toMatchObject({
      outcome: "needs_review", openedPage: false,
      reason: "required questions with no stored answer: Why do you want to work here?",
    });
    expect(result.screenshotPath).toBeUndefined();
    expect(calls).toEqual([]);
    expect(await readRecord(result.recordPath)).toMatchObject({
      missingRequired: [essay.label],
      fields: [{ label: "Email", source: "profile:email" }, { label: essay.label, value: null, source: "missing" }],
    });
  });

  it("goes on to the page when the pre-flight questions all have answers", async () => {
    expect(await run({ adapter: { preflight: async () => ({ kind: "open", fields: [email] }) } })).toMatchObject({
      outcome: "filled", openedPage: true,
    });
  });

  it("reports a failed pre-flight as an error with no page opened", async () => {
    const preflight = async () => {
      throw new Error("fetch failed");
    };
    expect(await run({ adapter: { preflight } })).toMatchObject({ outcome: "error", reason: "fetch failed", openedPage: false });
  });

  it("maps a blocker from opening the page", async () => {
    const openWith = (blocker: Blocker) => run({ deps: { openSession: async () => ({ kind: "blocked", blocker }) } });
    expect(await openWith({ kind: "captcha", detail: "challenge" })).toMatchObject({
      outcome: "needs_review", blocker: "captcha", reason: "captcha: challenge", openedPage: true,
    });
    const closed = await openWith({ kind: "closed", detail: "HTTP 404" });
    expect(closed).toMatchObject({ outcome: "closed", openedPage: true });
    expect(closed.blocker).toBeUndefined();
  });
});

describe("filling", () => {
  it("fills the resume first and records every field with its source", async () => {
    const result = await run({ session: { blockedRequests: () => ["https://x.test/?e=you@example.com"] } });
    expect(result).toMatchObject({ outcome: "filled", openedPage: true });
    expect(result.reason).toBeUndefined();
    expect(calls).toEqual(["open", "fill Resume", "fill Email", "fill GitHub", "screenshot", "close"]);
    expect(await readRecord(result.recordPath)).toMatchObject({
      jobKey: job.key, mode: "dry_run", outcome: "filled",
      blockedRequests: ["https://x.test/?e=you@example.com"],
      fields: [
        { label: "Email", value: profile.email, source: "profile:email" },
        { label: "Nickname", value: null, source: "blank" },
        { label: "GitHub", value: profile.links.github, source: "profile:github" },
        { label: "Resume", value: "resume.pdf", source: "profile:resume" },
      ],
    });
  });

  it("types nothing when a required question has no answer", async () => {
    const result = await run({ mode: "submit", session: { readFields: async () => [email, essay] } });
    expect(result).toMatchObject({ outcome: "needs_review", reason: `required questions with no stored answer: ${essay.label}` });
    expect(result.screenshotPath).toMatch(/\.png$/);
    expect(calls).toEqual(["open", "screenshot", "close"]);
  });

  it("needs review when the page has no fields", async () => {
    expect(await run({ mode: "submit", session: { readFields: async () => [] } })).toMatchObject({
      outcome: "needs_review", blocker: "unexpected",
    });
    expect(calls).not.toContain("mark");
  });

  it("stops at a failed required fill, without the value in the reason", async () => {
    const fill = async () => ({ ok: false as const, reason: `read back "${profile.email}x" for ${profile.email}\ncall log` });
    const result = await run({ mode: "submit", session: { readFields: async () => [email], fill } });
    expect(result).toMatchObject({ outcome: "needs_review" });
    expect(result.reason).toMatch(/^could not fill Email: .* for \[hidden\]$/);
    expect(calls).not.toContain("mark");
  });

  it("goes on after a failed optional fill and records it", async () => {
    const session = fakeSession();
    const result = await run({
      session: { fill: async (f) => (f.field === github ? { ok: false, reason: "no such field" } : session.fill(f)) },
    });
    expect(result.outcome).toBe("filled");
    expect(await readRecord(result.recordPath)).toMatchObject({ fields: [{}, {}, { label: "GitHub", fillError: "no such field" }, {}] });
  });

  it("plans a field that only shows up on the second read", async () => {
    const phone = field("f9", "Phone", { kind: "tel" });
    expect((await run({ session: { readFields: readsInTurn([email], [email, phone]) } })).outcome).toBe("filled");
    expect(calls.filter((c) => c.startsWith("fill"))).toEqual(["fill Email", "fill Phone"]);
  });

  it("stops when a blank optional field turns required", async () => {
    const readFields = readsInTurn([email, nickname], [email, { ...nickname, required: true }]);
    expect(await run({ mode: "submit", session: { readFields } })).toMatchObject({
      outcome: "needs_review", reason: "required questions with no stored answer: Nickname",
    });
    expect(calls).not.toContain("mark");
  });

  it("gives up after three passes on a form that keeps changing", async () => {
    let reads = 0;
    const readFields = async () => [{ ...email, key: `f${++reads}` }];
    expect(await run({ mode: "submit", session: { readFields } })).toMatchObject({
      outcome: "needs_review", reason: "required fields still empty after 3 passes: Email",
    });
    expect(calls).toEqual(["open", "fill Email", "fill Email", "fill Email", "screenshot", "close"]);
  });

  it("does not submit when a blocker shows up after filling", async () => {
    const blocker = async () => ({ kind: "off_site", detail: "evil.test" }) satisfies Blocker;
    expect(await run({ mode: "submit", session: { blocker } })).toMatchObject({ outcome: "needs_review", blocker: "off_site" });
    expect(calls).not.toContain("mark");
    expect(calls).not.toContain("submit");
  });
});

describe("submitting", () => {
  it("marks once, before submitting, and records the confirmation", async () => {
    const result = await run({ mode: "submit" });
    expect(result.outcome).toBe("submitted");
    expect(calls.slice(-5)).toEqual(["screenshot", "mark", "submit", "confirmation", "close"]);
    expect(calls.filter((c) => c === "mark")).toHaveLength(1);
    const record = await readRecord(result.recordPath);
    expect(record).toMatchObject({ outcome: "submitted", submitResult: { kind: "confirmed" } });
    expect(record).not.toHaveProperty("blockedRequests");
  });

  it("never marks or submits in a dry run", async () => {
    await run();
    expect(calls).not.toContain("mark");
    expect(calls).not.toContain("submit");
  });

  it("maps the other submit results", async () => {
    const submitWith = (result: Awaited<ReturnType<FormSession["submit"]>>) => run({ mode: "submit", session: { submit: async () => result } });
    expect(await submitWith({ kind: "rejected", errors: ["Phone is required", `${profile.email} is taken`] })).toMatchObject({
      outcome: "needs_review", reason: "form rejected: Phone is required; [hidden] is taken",
    });
    expect(await submitWith({ kind: "unconfirmed" })).toMatchObject({ outcome: "unconfirmed" });
    expect(await submitWith({ kind: "blocked", blocker: { kind: "captcha", detail: "x" } })).toMatchObject({
      outcome: "needs_review", blocker: "captcha", reason: "CAPTCHA after submit",
    });
    expect(await submitWith({ kind: "blocked", blocker: { kind: "off_site", detail: "acme.test" } })).toMatchObject({
      outcome: "needs_review", blocker: "off_site", reason: "off_site: acme.test",
    });
  });

  it("is an error, and never submits, when markSubmitting refuses", async () => {
    const result = await run({
      mode: "submit",
      markSubmitting() {
        throw new Error("this job was already submitted");
      },
    });
    expect(result).toMatchObject({ outcome: "error", reason: "this job was already submitted" });
    expect(calls).not.toContain("submit");
    expect(calls.at(-1)).toBe("close");
    expect(await readRecord(result.recordPath)).toMatchObject({ outcome: "error" });
  });

  it("is unconfirmed when submit throws after markSubmitting returned", async () => {
    const submit = async () => {
      throw new Error(`Target closed at https://jobs.lever.co/a?email=you%40example.com\n  - fill("secret")`);
    };
    const result = await run({ mode: "submit", session: { submit } });
    expect(result.outcome).toBe("unconfirmed");
    expect(result.reason).toMatch(/\(Target closed at https:\/\/jobs\.lever\.co\/a\)$/);
    expect(await readRecord(result.recordPath)).toMatchObject({ outcome: "unconfirmed" });
  });

  it("does not submit when the record or screenshot cannot be saved first", async () => {
    const fail = async () => {
      throw new Error("disk full");
    };
    expect((await run({ mode: "submit", deps: { writeRecord: fail } })).outcome).toBe("error");
    expect((await run({ mode: "submit", session: { screenshot: fail } })).outcome).toBe("error");
    expect(calls).not.toContain("mark");
  });

  it("stays submitted when the confirmation screenshot, the record update and the close all fail", async () => {
    let writes = 0;
    const result = await run({
      mode: "submit",
      session: {
        async screenshot(path) {
          if (path.endsWith(".confirm.png")) throw new Error("page crashed");
        },
        async close() {
          throw new Error("already closed");
        },
      },
      deps: {
        async writeRecord(path, record) {
          if (++writes > 1) throw new Error("disk full");
          await writeRecord(path, record);
        },
      },
    });
    expect(result).toMatchObject({ outcome: "submitted", reason: "the record could not be written: disk full" });
    expect(await readRecord(result.recordPath)).toMatchObject({ outcome: "unconfirmed" });
  });
});

describe("errors", () => {
  it("closes the session and still writes the record", async () => {
    const readFields = async () => {
      throw new Error("page\u001b[2J crashed");
    };
    const result = await run({ session: { readFields } });
    expect(result).toMatchObject({ outcome: "error", reason: "page [2J crashed", openedPage: true });
    expect(calls).toEqual(["open", "close"]);
    expect(await readRecord(result.recordPath)).toMatchObject({ outcome: "error" });
  });

  it("does not call a dry run filled when its record is lost", async () => {
    const lost = async () => {
      throw new Error("disk full");
    };
    expect(await run({ deps: { writeRecord: lost } })).toMatchObject({
      outcome: "error", reason: "the record could not be written: disk full",
    });
  });

  it("keeps a needs_review result and its blocker when the record is lost", async () => {
    const lost = async () => {
      throw new Error("disk full");
    };
    const openSession: ApplyOneDeps["openSession"] = async () => ({ kind: "blocked", blocker: { kind: "captcha", detail: "x" } });
    expect(await run({ deps: { writeRecord: lost, openSession } })).toMatchObject({ outcome: "needs_review", blocker: "captcha" });
  });
});
