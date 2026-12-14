import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import profileJson from "../examples/profile.example.json" with { type: "json" };
import rulesJson from "../examples/rules.example.json" with { type: "json" };
import type { Job } from "../src/match/prefilter.js";
import { ProfileSchema, RulesSchema } from "../src/profile/schema.js";
import { meetsMinimum, Scorer, type Score } from "../src/score/score.js";
import { dedupeKey, JobStore } from "../src/store/db.js";

const rules = RulesSchema.parse(rulesJson);
const profile = ProfileSchema.parse(profileJson);
const job = (over: Partial<Job> = {}): Job => ({
  id: "1", source: "test", url: "https://example.com/1", title: "Full Stack Developer", company: "Acme",
  location: "Remote", description: "Vue and Laravel", ...over,
});

describe("JobStore", () => {
  it("dedupes the same job across boards", () => {
    const store = new JobStore(":memory:");
    expect(store.addJobs([job(), job({ source: "other", id: "2", title: "Full-Stack Developer" })])).toBe(1);
    expect(store.addJobs([job()])).toBe(0);
    expect(dedupeKey(job({ company: "ACME" }))).toBe(dedupeKey(job()));
  });

  it("moves jobs through filter and score states", () => {
    const store = new JobStore(":memory:");
    store.addJobs([job(), job({ id: "2", title: "Data Analyst" })]);
    const [a, b] = store.unfiltered();
    store.setPrefilter(a.key, { pass: true, reasons: [] });
    store.setPrefilter(b.key, { pass: false, reasons: ["title"] });
    expect(store.unfiltered()).toHaveLength(0);
    const pending = store.unscored(10);
    expect(pending.map((j) => j.title)).toEqual(["Full Stack Developer"]);
    const score: Score = { level: "partial", fit: 70, matchedSkills: ["Vue"], missingSkills: [], summary: "ok", concerns: [] };
    store.setScore(pending[0].key, score, "to_apply");
    expect(store.byStatus("to_apply")[0].score).toEqual(score);
    expect(store.counts()).toEqual({ to_apply: 1, skipped: 1 });
  });
});

describe("Scorer", () => {
  it("sends a cached system prompt and returns the parsed score", async () => {
    const score: Score = { level: "qualified", fit: 88, matchedSkills: ["Laravel"], missingSkills: [], summary: "Strong match", concerns: [] };
    let sent: any;
    const client = {
      messages: {
        parse: async (req: unknown) => {
          sent = req;
          return { parsed_output: score, stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 } };
        },
      },
    } as unknown as Anthropic;
    const scorer = new Scorer(profile, rules, { client, model: "claude-opus-5-5" });
    expect(await scorer.score(job())).toEqual(score);
    expect(sent.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(sent.system[0].text).toContain(profile.headline);
    expect(sent.system[0].text).toContain("PHP 70000 per month");
    expect(sent.messages[0].content).toContain("Title: Full Stack Developer");
    expect(scorer.usage).toEqual({ input: 100, cacheRead: 900, cacheWrite: 0, output: 50 });
  });

  it("applies the minimum match level", () => {
    const s = (level: Score["level"]): Score => ({ level, fit: 50, matchedSkills: [], missingSkills: [], summary: "", concerns: [] });
    expect(meetsMinimum(s("partial"), rules)).toBe(true);
    expect(meetsMinimum(s("not_fit"), rules)).toBe(false);
    expect(meetsMinimum(s("partial"), { ...rules, minimumMatch: "qualified" })).toBe(false);
  });
});
