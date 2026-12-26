import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import answers from "../examples/answers.example.json" with { type: "json" };
import exampleProfile from "../examples/profile.example.json" with { type: "json" };
import rules from "../examples/rules.example.json" with { type: "json" };
import type { Job } from "../src/match/prefilter.js";
import { localDay } from "../src/store/applications.js";
import { dedupeKey, JobStore } from "../src/store/db.js";
import { startFixtureServer, type FixtureServer } from "./helpers/fixture-server.js";
import { makePdf } from "./helpers/make-pdf.js";

// Spawns the real CLI and a real browser, against the ATS fixtures on a local port and temp dirs only.

const repo = process.cwd();
const cli = join(repo, "src", "cli", "apply.ts");
// Windows cannot send Ctrl-C to one process, so a message from the test stands in for it.
const signalOnMessage = "data:text/javascript,process.on('message',()=>process.emit('SIGINT'));process.channel?.unref()";

// The example number is mostly zeros, which the PII guard also finds in the ids below.
const profile = { ...exampleProfile, phone: "+63 917 555 0123" };
const fullName = `${profile.name.first} ${profile.name.last}`;
const location = "City of San Fernando, Pampanga, Philippines";
const leverId = "00000000-0000-4000-8000-00000000000a";
const ashbyId = "00000000-0000-4000-8000-00000000000b";
const leverForm = `/acme/${leverId}/apply`;

function job(source: string, id: string, title: string): Job {
  return { source, id, title, company: "Acme", url: "https://example.com/job", location: "Remote", description: "" };
}
const greenhouseJob = job("greenhouse", "acme:123", "Greenhouse Role");
// The title tries to colour the terminal.
const leverJob = job("lever", `acme:${leverId}`, "Lever \u001b[31mRole");
const ashbyJob = job("ashby", `acme:${ashbyId}`, "Ashby Role");
const leverKey = dedupeKey(leverJob);

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function fixture(path: string): Promise<string> {
  return readFile(new URL(`./fixtures/ats/${path}`, import.meta.url), "utf8");
}

describe("apply CLI", () => {
  let dir: string;
  let server: FixtureServer;
  let child: ChildProcess | undefined;
  /** Runs when the Lever form is loaded; lets a test interrupt the CLI in the middle of a job. */
  let onLeverForm: () => void;

  beforeEach(async () => {
    onLeverForm = () => {};
    dir = await mkdtemp(join(tmpdir(), "jobhunt-apply-"));
    const likesTesting = { id: "likes_testing", patterns: ["do you like testing"], answer: "Yes" };
    await Promise.all([
      writeFile(join(dir, "profile.json"), JSON.stringify(profile)),
      writeFile(join(dir, "answers.json"), JSON.stringify([...answers, likesTesting])),
      writeFile(join(dir, "rules.json"), JSON.stringify(rules)),
      writeFile(join(dir, "resume.pdf"), makePdf([fullName, profile.email])),
    ]);

    const [ghJob, ghConfirmation, ghQuestions, leverApply, leverThanks, ashbyApplication, ashbySuccess] = await Promise.all(
      [
        "greenhouse/job.html", "greenhouse/confirmation.html", "greenhouse/questions.json",
        "lever/apply.html", "lever/thanks.html", "ashby/application.html", "ashby/success.html",
      ].map(fixture),
    );
    server = await startFixtureServer({
      "/v1/boards/acme/jobs/123": { type: "application/json", body: ghQuestions ?? "" },
      "/acme/jobs/123": { body: ghJob ?? "" },
      "/acme/jobs/123/confirmation": { body: ghConfirmation ?? "" },
      [`/v0/postings/acme/${leverId}`]: { type: "application/json", body: "{}" },
      [leverForm]: (req) => {
        if (req.method === "POST") return { body: leverThanks ?? "" };
        onLeverForm();
        return { body: leverApply ?? "" };
      },
      "/searchLocations": { type: "application/json", body: JSON.stringify([{ name: location }]) },
      [`/acme/${ashbyId}/application`]: { body: ashbyApplication ?? "" },
      "/upload": { body: "" },
      "/submit": { body: ashbySuccess ?? "" },
    });
  });

  afterEach(async () => {
    child?.kill();
    child = undefined;
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  function runCli(args: string[], origin = server.origin, extra: Record<string, string> = {}): Promise<Run> {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("JOBHUNT_") || k === "JOBHUNT_BROWSER"));
    const env = { ...clean, JOBHUNT_DATA: dir, JOBHUNT_DB: join(dir, "jobhunt.db"), JOBHUNT_ATS_ORIGIN: origin, TEMP: dir, TMP: dir, TMPDIR: dir, ...extra };
    return new Promise((resolve) => {
      const spawned = spawn(process.execPath, ["--import", "tsx", "--import", signalOnMessage, cli, ...args], {
        cwd: repo,
        env,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      child = spawned;
      let stdout = "";
      let stderr = "";
      spawned.stdout?.on("data", (d) => (stdout += String(d)));
      spawned.stderr?.on("data", (d) => (stderr += String(d)));
      spawned.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  }

  /** Opens the database, and closes it again so the CLI has it to itself. */
  function withStore<T>(use: (store: JobStore) => T): T {
    const store = new JobStore(join(dir, "jobhunt.db"));
    try {
      return use(store);
    } finally {
      store.close();
    }
  }

  /** One job per ATS, the Lever one fitting best. */
  function seedJobs(): void {
    withStore((store) => {
      store.addJobs([greenhouseJob, leverJob, ashbyJob]);
      for (const [j, fit] of [[greenhouseJob, 80], [leverJob, 90], [ashbyJob, 70]] as const) {
        store.setScore(dedupeKey(j), { level: "qualified", fit, matchedSkills: [], missingSkills: [], summary: "", concerns: [] }, "to_apply");
      }
    });
  }

  function counts() {
    return withStore((store) => store.counts());
  }

  function leverOutcomes() {
    return withStore((store) => store.applications().history(leverKey).map((r) => r.outcome));
  }

  function sentToday() {
    return withStore((store) => store.applications().submittedOn(today()));
  }

  function today(): string {
    return localDay(new Date(), profile.location.timezone);
  }

  function posts(): string[] {
    return server.requests.filter((r) => r.method === "POST").map((r) => r.url);
  }

  function received(): string {
    return server.requests.map((r) => decodeURIComponent(r.url.replaceAll("+", " ")) + r.body).join("\n");
  }

  describe("setup errors", () => {
    it.each([
      "http://example.com",
      "https://jobs.lever.co",
      "http://127.0.0.1.example.com",
      "http://127.0.0.1@example.com",
      "ftp://127.0.0.1",
      "127.0.0.1:1234",
      "",
    ])("refuses JOBHUNT_ATS_ORIGIN=%j before it opens anything", async (origin) => {
      const run = await runCli(["--submit"], origin);
      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain("JOBHUNT_ATS_ORIGIN");
      expect(existsSync(join(dir, "jobhunt.db"))).toBe(false);
    }, 60_000);

    it.each([
      ["--Submit"],
      ["--submit=yes"],
      ["--sub"],
      ["submit"],
      ["--limit=0"],
      ["--limit=-1"],
      ["--limit=1.5"],
      ["--limit=1e3"],
      ["--limit=ten"],
      ["--limit="],
      ["--delay-ms=soon"],
    ])("refuses %s", async (flag) => {
      const run = await runCli([flag]);
      expect(run.code).not.toBe(0);
      expect(run.stderr).not.toBe("");
      expect(existsSync(join(dir, "jobhunt.db"))).toBe(false);
    }, 60_000);

    it.each(["--help", "-h"])("explains its options with %s, even without a profile", async (flag) => {
      await rm(join(dir, "profile.json"));
      const run = await runCli([flag]);
      expect(run).toMatchObject({ code: 0 });
      for (const option of ["--limit", "--job", "--headed", "--submit"]) expect(run.stdout).toContain(option);
    });

    it("says so when the resume is missing", async () => {
      await rm(join(dir, "resume.pdf"));
      const run = await runCli([]);
      expect(run.code).not.toBe(0);
      expect(run.stderr).toMatch(/Resume file .*resume\.pdf not found/);
    }, 60_000);

    it("names the browser it could not start, and how to choose another", async () => {
      const run = await runCli([], server.origin, { JOBHUNT_BROWSER: "chromium", PLAYWRIGHT_BROWSERS_PATH: join(dir, "none") });
      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain('Could not start the browser "chromium"');
      expect(run.stderr).toContain("npx playwright-core install chromium");
      expect(server.requests).toEqual([]);
    }, 60_000);
  });

  describe.skipIf(process.env.JOBHUNT_SKIP_BROWSER_TESTS === "1")("with a browser", () => {
    it("fills one form per ATS in a dry run, and sends nothing personal but the location search", async () => {
      seedJobs();
      const run = await runCli(["--delay-ms", "0"]);
      expect(run.code).toBe(0);
      expect(run.stdout).toContain("Dry run: forms are filled but not submitted.");
      expect(run.stdout).toContain("Attempted 3 jobs: 3 filled.");
      expect(counts()).toEqual({ to_apply: 3 });

      const day = join(dir, "applications", today());
      const files = await readdir(day);
      expect(files.filter((f) => f.endsWith(".png"))).toHaveLength(3);
      const records = await Promise.all(files.filter((f) => f.endsWith(".json")).map((f) => readFile(join(day, f), "utf8")));
      expect(records).toHaveLength(3);
      // Each form did hold the details that must not leave.
      for (const record of records) expect(record).toContain(profile.email);

      expect(posts()).toEqual([]);
      for (const secret of [profile.email, profile.name.first, profile.name.last, "917 555 0123", "9175550123", "your-name"]) {
        expect(received()).not.toContain(secret);
        expect(run.stdout).not.toContain(secret);
      }
      // Lever only keeps a location picked from its own search.
      expect(received()).toContain(`/searchLocations?text=${location}`);
      expect(run.stdout).not.toContain("\u001b[31m");
    }, 120_000);

    it("submits for real with --submit, and never twice", async () => {
      seedJobs();
      const first = await runCli(["--submit", "--limit", "1", "--delay-ms", "0"]);
      expect(first.code).toBe(0);
      expect(first.stdout).toContain("Submitting for real: up to 1 applications today (cap 100, already sent 0)");
      expect(first.stdout).toContain("Sent today: 1. Left of the daily cap: 99.");
      expect(posts()).toEqual([leverForm]);
      expect(counts()).toEqual({ applied: 1, to_apply: 2 });
      expect(sentToday()).toBe(1);

      // As if something had put the job back in the queue.
      withStore((store) => store.setStatus(leverKey, "to_apply"));
      const second = await runCli(["--submit", "--delay-ms", "0"]);
      expect(second.code).toBe(0);
      expect(second.stdout).toContain("already submitted");
      expect(second.stdout).toContain("Attempted 2 jobs: 2 submitted.");
      expect(posts().filter((url) => url === leverForm)).toHaveLength(1);
      expect(posts().filter((url) => url === "/submit")).toHaveLength(1);
      expect(counts()).toEqual({ applied: 3 });
      expect(sentToday()).toBe(3);
    }, 120_000);

    it("makes no requests with --submit once the daily cap is reached", async () => {
      seedJobs();
      await writeFile(join(dir, "rules.json"), JSON.stringify({ ...rules, dailyCap: 1 }));
      withStore((store) => {
        const log = store.applications();
        const id = log.start({ jobKey: dedupeKey(ashbyJob), ats: "ashby", mode: "submit", localDay: today(), now: new Date() });
        log.markSubmitting(id, 100);
        log.finish(id, { outcome: "submitted", now: new Date(), jobStatus: "applied" });
      });
      const run = await runCli(["--submit"]);
      expect(run.code).toBe(0);
      expect(run.stdout).toContain("Daily cap reached");
      expect(run.stdout).not.toContain("Submitting for real");
      expect(server.requests).toEqual([]);
    }, 60_000);

    it("sends only the job named by --job, though another fits better", async () => {
      seedJobs();
      const run = await runCli(["--submit", "--job", dedupeKey(ashbyJob), "--delay-ms", "0"]);
      expect(run.code).toBe(0);
      expect(run.stdout).toContain("Attempted 1 jobs: 1 submitted.");
      expect(posts().filter((url) => url === "/submit")).toHaveLength(1);
      expect(posts()).not.toContain(leverForm);
      expect(counts()).toEqual({ applied: 1, to_apply: 2 });
    }, 60_000);

    it("sends nothing with --submit when required questions have no stored answer", async () => {
      seedJobs();
      await writeFile(join(dir, "answers.json"), "[]");
      const run = await runCli(["--submit", "--delay-ms", "0"]);
      expect(run.code).toBe(0);
      expect(run.stdout).toContain("Attempted 3 jobs: 3 needs_review.");
      expect(run.stdout).toContain("required questions with no stored answer");
      expect(posts()).toEqual([]);
      expect(counts()).toEqual({ needs_review: 3 });
      expect(sentToday()).toBe(0);
    }, 60_000);

    it("finishes the current job after one Ctrl-C, then stops", async () => {
      seedJobs();
      onLeverForm = () => child?.send("ctrl-c");
      const run = await runCli(["--submit"]);
      expect(run.code).toBe(0);
      expect(run.stdout).toContain("Stopping after the current job.");
      expect(run.stdout).toContain("Attempted 1 jobs: 1 submitted.");
      expect(posts()).toEqual([leverForm]);
      expect(counts()).toEqual({ applied: 1, to_apply: 2 });
    }, 60_000);

    it("quits at once on a second Ctrl-C", async () => {
      seedJobs();
      onLeverForm = () => {
        child?.send("ctrl-c");
        child?.send("ctrl-c");
      };
      const run = await runCli(["--submit"]);
      expect(run.code).not.toBe(0);
      expect(posts()).toEqual([]);
      expect(leverOutcomes()).toEqual(["started"]);
    }, 60_000);
  });
});
