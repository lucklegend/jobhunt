/**
 * Step 3: fill in the application forms of the to_apply jobs on Greenhouse, Lever and Ashby.
 *   npm run apply                          # dry run: fill up to 10 forms, submit nothing
 *   npm run apply -- --limit 3             # attempt at most 3 jobs
 *   npm run apply -- --job <key> --headed  # one job, with the browser window visible
 *   npm run apply -- --submit              # send applications for real, up to dailyCap a day
 */
import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createApplyOne } from "../apply/apply-one.js";
import { artifactPaths, resolveResume, safeText, writeRecord } from "../apply/artifacts.js";
import { createAshbyAdapter } from "../apply/ats/ashby.js";
import { createGreenhouseAdapter } from "../apply/ats/greenhouse.js";
import { createLeverAdapter } from "../apply/ats/lever.js";
import { browserChannel, launchBrowser, type BrowserChannel, type LaunchedBrowser } from "../apply/browser/launch.js";
import { openFormSession } from "../apply/browser/session.js";
import { createFetchJson } from "../apply/http.js";
import { runApply, type RunSummary } from "../apply/run.js";
import type { ApplyMode, AtsAdapter } from "../apply/types.js";
import { isLocalHost } from "../ollama/client.js";
import { loadSetup } from "../profile/load.js";
import type { Profile } from "../profile/schema.js";
import { localDay } from "../store/applications.js";
import { JobStore } from "../store/db.js";

const dataDir = process.env.JOBHUNT_DATA ?? "data";

const USAGE = `Fills in the application forms of the to_apply jobs on Greenhouse, Lever and Ashby.

  npm run apply                 dry run: fill up to 10 forms, submit nothing
  npm run apply -- [options]

  --limit <n>   attempt at most n jobs
  --job <key>   only the job with this key
  --headed      show the browser window
  --submit      send applications for real, up to dailyCap a day
  --help, -h    show this text`;

function readFlags(hasOverride: boolean) {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean", short: "h", default: false },
      submit: { type: "boolean", default: false },
      headed: { type: "boolean", default: false },
      limit: { type: "string" },
      job: { type: "string" },
      "delay-ms": { type: "string" },
    },
  });
  // For tests only: against the real sites it would take away the pacing.
  if (values["delay-ms"] !== undefined && !hasOverride) throw new Error("Unknown option '--delay-ms'");
  const mode: ApplyMode = values.submit ? "submit" : "dry_run";
  return {
    help: values.help,
    mode,
    headless: !values.headed,
    jobKey: values.job,
    limit: wholeNumber("--limit", values.limit, 1),
    maxDelayMs: wholeNumber("--delay-ms", values["delay-ms"], 0),
  };
}

function wholeNumber(flag: string, text: string | undefined, min: number): number | undefined {
  if (text === undefined) return undefined;
  const n = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(n) || n < min) {
    throw new Error(`${flag} must be a whole number of at least ${min}, not "${text}"`);
  }
  return n;
}

/** Forms are filled with personal data, so an address from the environment may only point at this machine. */
function localOrigin(override: string | undefined): string | undefined {
  if (override === undefined) return undefined;
  const url = URL.canParse(override) ? new URL(override) : undefined;
  if (!url || !/^https?:$/.test(url.protocol) || !isLocalHost(url.origin)) {
    throw new Error("JOBHUNT_ATS_ORIGIN is for tests and must be a local address such as http://127.0.0.1:1234");
  }
  return url.origin;
}

function createAdapters(origin: string | undefined): AtsAdapter[] {
  const deps = { fetchJson: createFetchJson(), formOrigin: origin, apiOrigin: origin };
  return [createGreenhouseAdapter(deps), createLeverAdapter(deps), createAshbyAdapter({ formOrigin: origin })];
}

/** What no request may carry in a dry run. */
function guardTokens({ email, phone, name }: Pick<Profile, "email" | "phone" | "name">): string[] {
  const names = [`${name.first} ${name.last}`];
  if (name.middle?.trim()) names.push(`${name.first} ${name.middle} ${name.last}`);
  return [email, phone, ...names];
}

async function startBrowser(channel: BrowserChannel, headless: boolean): Promise<LaunchedBrowser> {
  try {
    return await launchBrowser({ channel, headless });
  } catch (err) {
    const [detail = ""] = errorText(err).split("\n");
    throw new Error(
      `Could not start the browser "${channel}": ${detail}\n` +
        "Set JOBHUNT_BROWSER to msedge, chrome or chromium. For chromium, first run: npx playwright-core install chromium",
    );
  }
}

/** Aborts on the first Ctrl-C, which lets the current job finish. The second one exits at once. */
function stopOnCtrlC(): AbortSignal {
  const stop = new AbortController();
  process.on("SIGINT", () => {
    if (stop.signal.aborted) process.exit(130);
    console.log("Stopping after the current job. Press Ctrl-C again to quit at once.");
    stop.abort();
  });
  return stop.signal;
}

function printSummary({ attempted, byOutcome, submittedToday, remainingCap, stoppedAts }: RunSummary, store: JobStore): void {
  const outcomes = Object.entries(byOutcome).map(([outcome, n]) => `${n} ${outcome}`);
  console.log(`Attempted ${attempted} jobs${outcomes.length ? `: ${outcomes.join(", ")}` : ""}.`);
  console.log(`Sent today: ${submittedToday}. Left of the daily cap: ${remainingCap}.`);
  if (stoppedAts.length) console.log(`Stopped early after a CAPTCHA or repeated trouble: ${stoppedAts.join(", ")}.`);
  console.log("Totals by status:", store.counts());
}

async function run(): Promise<void> {
  const origin = localOrigin(process.env.JOBHUNT_ATS_ORIGIN);
  const { help, mode, headless, jobKey, limit, maxDelayMs } = readFlags(origin !== undefined);
  if (help) {
    console.log(USAGE);
    return;
  }
  const channel = browserChannel(process.env, process.platform);

  const { profile, answers, rules } = await loadSetup(dataDir);
  const resumePath = resolveResume(dataDir, profile.resumeFile);
  await access(resumePath).catch(() => {
    throw new Error(`Resume file ${resumePath} not found.`);
  });

  const { dailyCap } = rules;
  const { timezone: timeZone } = profile.location;
  const now = () => new Date();
  const store = new JobStore(process.env.JOBHUNT_DB ?? join(dataDir, "jobhunt.db"));
  try {
    const log = store.applications();
    const stop = stopOnCtrlC();
    const { browser, close } = await startBrowser(channel, headless);
    try {
      if (mode === "submit") {
        const sent = log.submittedOn(localDay(now(), timeZone));
        const remaining = Math.max(0, dailyCap - sent);
        const most = Math.min(limit ?? remaining, remaining);
        // With nothing left, runApply says that the cap is reached.
        if (most > 0) console.log(`Submitting for real: up to ${most} applications today (cap ${dailyCap}, already sent ${sent})`);
      } else {
        const dir = resolve(dataDir, "applications");
        console.log(`Dry run: forms are filled but not submitted. Screenshots and records go to ${dir}`);
      }

      const tokens = guardTokens(profile);
      const applyOne = createApplyOne({
        mode,
        profile,
        answers,
        resumePath,
        dataDir,
        openSession: (adapter, job) => openFormSession(browser, adapter, job, { mode, guardTokens: tokens }),
        writeRecord,
        artifactPaths,
        now,
      });
      const summary = await runApply({
        jobs: store,
        log,
        adapters: createAdapters(origin),
        applyOne,
        mode,
        limit,
        jobKey,
        dailyCap,
        timeZone,
        now,
        // Rejects when Ctrl-C cuts the wait short; the run then stops by itself.
        sleep: (ms) => sleep(Math.min(ms, maxDelayMs ?? ms), undefined, { signal: stop }).catch(() => undefined),
        random: Math.random,
        print: console.log,
        aborted: () => stop.aborted,
      });
      printSummary(summary, store);
    } finally {
      await close();
    }
  } finally {
    store.close();
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

try {
  await run();
} catch (err) {
  console.error(errorText(err).split("\n").map(safeText).join("\n"));
  // Not process.exit(), which crashes Node on Windows while handles are still closing.
  process.exitCode = 1;
}
