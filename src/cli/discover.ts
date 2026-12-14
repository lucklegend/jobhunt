/**
 * Step 2: collect jobs from every source, filter them, and score the survivors with Claude.
 *   npm run discover                 # fetch, filter and score up to 150 jobs
 *   npm run discover -- --no-score   # fetch and filter only (no API cost)
 *   npm run discover -- --limit 50   # score at most 50 jobs this run
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { prefilter } from "../match/prefilter.js";
import { loadSetup } from "../profile/load.js";
import { meetsMinimum, Scorer } from "../score/score.js";
import { atsSources, type Companies } from "../sources/ats.js";
import { boardSources } from "../sources/boards.js";
import type { Source } from "../sources/util.js";
import { JobStore } from "../store/db.js";

const { values: args } = parseArgs({
  options: { "no-score": { type: "boolean", default: false }, limit: { type: "string", default: "150" } },
});
const dataDir = process.env.JOBHUNT_DATA ?? "data";

/** USD per million tokens: input, output, cache read, cache write (5 min). */
const PRICES: Record<string, [number, number, number, number]> = {
  "claude-opus-5-5": [4, 20, 0.2, 5],
  "claude-sonnet-5-5": [2, 10, 0.1, 2.5],
  "claude-haiku-5-5": [0.1, 0.5, 0.01, 0.125],
};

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

console.log("Collecting jobs...");
await collect(store, [...boardSources, ...atsSources(await loadCompanies())]);

const unfiltered = store.unfiltered();
let passed = 0;
for (const job of unfiltered) {
  const r = prefilter(job, rules);
  store.setPrefilter(job.key, r);
  if (r.pass) passed++;
}
console.log(`Filtered ${unfiltered.length} new jobs: ${passed} passed title/location/salary checks.`);

if (!args["no-score"]) {
  const toScore = store.unscored(Number(args.limit));
  const scorer = new Scorer(profile, rules);
  console.log(`Scoring ${toScore.length} jobs with ${scorer.model}...`);
  let good = 0;
  let failed = 0;
  await mapLimit(toScore, 4, async (job) => {
    try {
      const score = await scorer.score(job);
      const ok = meetsMinimum(score, rules);
      store.setScore(job.key, score, ok ? "to_apply" : "skipped");
      if (ok) good++;
      console.log(`  [${score.level.padEnd(9)} ${String(score.fit).padStart(3)}] ${job.title} @ ${job.company}`);
    } catch (e) {
      failed++;
      if (e instanceof Anthropic.AuthenticationError) {
        console.error("Claude API key missing or invalid. Set ANTHROPIC_API_KEY in .env.");
        process.exit(1);
      }
      console.warn(`  could not score ${job.title} @ ${job.company}: ${(e as Error).message}`);
    }
  });
  const p = PRICES[scorer.model];
  const u = scorer.usage;
  const cost = p ? (u.input * p[0] + u.output * p[1] + u.cacheRead * p[2] + u.cacheWrite * p[3]) / 1e6 : undefined;
  console.log(`${good} jobs ready to apply${failed ? `, ${failed} could not be scored` : ""}.`);
  console.log(`Tokens: ${u.input} in, ${u.cacheRead} cached, ${u.output} out${cost === undefined ? "" : ` (about $${cost.toFixed(2)})`}.`);
}

console.log("Totals by status:", store.counts());
store.close();
