/**
 * Step 2: collect jobs from every source, filter them, and score the survivors
 * with Ollama, keyword matching or Claude (JOBHUNT_SCORER in .env).
 *   npm run discover                 # fetch, filter and score up to 150 jobs
 *   npm run discover -- --no-score   # fetch and filter only (no API cost)
 *   npm run discover -- --limit 50   # score at most 50 jobs this run
 *   npm run discover -- --recheck    # filter and score the saved jobs again; fetch nothing
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { CLAUDE_KEY_MESSAGE, isClaudeCredentialError } from "./claude-errors.js";
import { prefilter } from "../match/prefilter.js";
import { loadSetup } from "../profile/load.js";
import { createScorer } from "../score/factory.js";
import { meetsMinimum } from "../score/score.js";
import { atsSources, type Companies } from "../sources/ats.js";
import { boardSources } from "../sources/boards.js";
import type { Source } from "../sources/util.js";
import { JobStore } from "../store/db.js";

const { values: args } = parseArgs({
  options: {
    "no-score": { type: "boolean", default: false },
    limit: { type: "string", default: "150" },
    recheck: { type: "boolean", default: false },
  },
});
const dataDir = process.env.JOBHUNT_DATA ?? "data";


async function loadCompanies(): Promise<Companies> {
  try {
    return JSON.parse(await readFile(join(dataDir, "companies.json"), "utf8")) as Companies;
  } catch {
    console.warn("No data/companies.json; skipping company career sites.");
    return { greenhouse: [], lever: [], ashby: [] };
  }
}

async function collect(store: JobStore, sources: Source[]): Promise<void> {
  const results = await Promise.allSettled(sources.map((s) => s.fetchJobs()));
  results.forEach((r, i) => {
    const name = sources[i].name;
    if (r.status === "fulfilled") {
      const added = store.addJobs(r.value);
      console.log(`  ${name}: ${r.value.length} jobs, ${added} new`);
    } else {
      console.warn(`  ${name}: failed (${(r.reason as Error).message})`);
    }
  });
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

const { profile, rules } = await loadSetup(dataDir);
const store = new JobStore(process.env.JOBHUNT_DB ?? join(dataDir, "jobhunt.db"));

if (args.recheck) {
  console.log(`Rechecking ${store.resetForRecheck()} saved jobs...`);
} else {
  console.log("Collecting jobs...");
  await collect(store, [...boardSources, ...atsSources(await loadCompanies())]);
}

const unfiltered = store.unfiltered();
let passed = 0;
for (const job of unfiltered) {
  const r = prefilter(job, rules);
  store.setPrefilter(job.key, r);
  if (r.pass) passed++;
}
console.log(`Filtered ${unfiltered.length} jobs: ${passed} passed title/location/salary checks.`);

if (!args["no-score"]) {
  const toScore = store.unscored(Number(args.limit));
  const scorer = await createScorer(profile, rules);
  console.log(`Scoring ${toScore.length} jobs with ${scorer.name}...`);
  let good = 0;
  let failed = 0;
  await mapLimit(toScore, scorer.name.startsWith("Ollama") ? 1 : 4, async (job) => {
    try {
      const score = await scorer.score(job);
      const ok = meetsMinimum(score, rules);
      store.setScore(job.key, score, ok ? "to_apply" : "skipped");
      if (ok) good++;
      console.log(`  [${score.level.padEnd(9)} ${String(score.fit).padStart(3)}] ${job.title} @ ${job.company}`);
    } catch (e) {
      failed++;
      if (isClaudeCredentialError(e)) {
        console.error(CLAUDE_KEY_MESSAGE);
        process.exit(1);
      }
      console.warn(`  could not score ${job.title} @ ${job.company}: ${(e as Error).message}`);
    }
  });
  console.log(`${good} jobs ready to apply${failed ? `, ${failed} could not be scored` : ""}.`);
  if (scorer.report) console.log(scorer.report());
}

console.log("Totals by status:", store.counts());
store.close();
