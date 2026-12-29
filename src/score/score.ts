import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import type { Job } from "../match/prefilter.js";
import type { Profile, Rules } from "../profile/schema.js";

export const ScoreSchema = z.object({
  level: z.enum(["qualified", "partial", "not_fit"]),
  /** How well the candidate fits. The prompt ties it to the level. */
  fit: z.number().int().min(0).max(100).describe("How well the candidate fits, from 0 to 100"),
  matchedSkills: z.array(z.string()),
  missingSkills: z.array(z.string()),
  /** One or two sentences a person can skim. */
  summary: z.string(),
  /** Deal-breakers or risks: location limits, required degree/visa, language, clearly too senior, etc. */
  concerns: z.array(z.string()),
});
export type Score = z.infer<typeof ScoreSchema>;

/** Default model; set JOBHUNT_SCORE_MODEL to use another (e.g. claude-haiku-5-5 to cut cost). */
export const DEFAULT_SCORE_MODEL = "claude-opus-5-5";

const LEVELS = { not_fit: 0, partial: 1, qualified: 2 } as const;

/** Whether a score is good enough to apply, given the rules' minimum match. */
export function meetsMinimum(score: Score, rules: Rules): boolean {
  return LEVELS[score.level] >= LEVELS[rules.minimumMatch];
}

export function systemPrompt(profile: Profile, rules: Rules): string {
  // Kept identical across calls so it is served from the prompt cache.
  const candidate = {
    headline: profile.headline,
    summary: profile.summary,
    yearsOfExperience: profile.yearsOfExperience,
    location: profile.location,
    skills: profile.skills,
    experience: profile.experience,
    education: profile.education,
  };
  return `You screen job postings for one candidate and decide whether they should apply.

Levels:
- "qualified": meets the core requirements (main stack, years, seniority). Missing a nice-to-have is fine.
- "partial": meets most core requirements; gaps could be learned quickly or offset by related experience (e.g. React asked, candidate has Vue; Java asked as one of several languages). A reasonable hiring manager might still interview them.
- "not_fit": a core requirement is clearly missing (different primary stack with no overlap, a required license/degree/clearance/citizenship, on-site outside the allowed areas, a remote role limited to countries the candidate isn't in, or a language other than English required).

"fit" is a whole number from 0 to 100, not a yes/no flag or a fraction. It ranks jobs within a level, so use the whole range and avoid giving every job the same number:
- "qualified": 70 to 100. 95 or more means nearly every requirement is met; 70 means only just qualified.
- "partial": 40 to 69.
- "not_fit": 0 to 39.

Be realistic, not generous: a "partial" should be worth the recruiter's time. Only list skills that the posting actually mentions. Write "concerns" only for things that could disqualify the candidate or that they should know before applying.

Candidate is based in ${profile.location.city}, ${profile.location.country} (${profile.location.timezone}).
Allowed work setups: ${rules.locations.remote ? "remote" : "no remote"}; on-site or hybrid only in: ${rules.locations.onsiteOrHybrid.join(", ")}.
Minimum pay: ${rules.salary.currency} ${rules.salary.minimumMonthly} per month.

Candidate profile:
${JSON.stringify(candidate, null, 1)}`;
}

export function jobMessage(job: Job): string {
  const pay = job.salary
    ? `${job.salary.currency} ${job.salary.min ?? "?"}-${job.salary.max ?? "?"} per ${job.salary.period}`
    : "not listed";
  return `Job posting:
Title: ${job.title}
Company: ${job.company}
Location: ${job.location}${job.remote === undefined ? "" : job.remote ? " (remote)" : " (not remote)"}
Pay: ${pay}

${job.description}`;
}

/** Anything that can rate a job. */
export interface JobScorer {
  readonly name: string;
  score(job: Job): Promise<Score>;
  /** Printed after a run, e.g. token use and cost. */
  report?(): string;
}

export class Scorer implements JobScorer {
  private client: Anthropic;
  private system: string;
  readonly model: string;
  get name() {
    return `Claude (${this.model})`;
  }
  usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

  constructor(profile: Profile, rules: Rules, opts: { client?: Anthropic; model?: string } = {}) {
    this.client = opts.client ?? new Anthropic();
    this.model = opts.model ?? process.env.JOBHUNT_SCORE_MODEL ?? DEFAULT_SCORE_MODEL;
    this.system = systemPrompt(profile, rules);
  }

  async score(job: Job): Promise<Score> {
    const response = await this.client.messages.parse({
      model: this.model,
      max_tokens: 4000,
      system: [{ type: "text", text: this.system, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: jobMessage(job) }],
      output_config: { effort: "low", format: zodOutputFormat(ScoreSchema) },
    });
    const u = response.usage;
    this.usage.input += u.input_tokens;
    this.usage.cacheRead += u.cache_read_input_tokens ?? 0;
    this.usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
    this.usage.output += u.output_tokens;

    if (response.stop_reason === "refusal") throw new Error(`Claude declined to score "${job.title}"`);
    if (!response.parsed_output) throw new Error(`No score returned for "${job.title}" (stop: ${response.stop_reason})`);
    return response.parsed_output;
  }

  report(): string {
    const p = PRICES[this.model];
    const u = this.usage;
    const cost = p ? (u.input * p[0] + u.output * p[1] + u.cacheRead * p[2] + u.cacheWrite * p[3]) / 1e6 : undefined;
    return `Tokens: ${u.input} in, ${u.cacheRead} cached, ${u.output} out${cost === undefined ? "" : ` (about $${cost.toFixed(2)})`}.`;
  }
}

/** USD per million tokens: input, output, cache read, cache write (5 min). */
const PRICES: Record<string, [number, number, number, number]> = {
  "claude-opus-5-5": [4, 20, 0.2, 5],
  "claude-sonnet-5-5": [2, 10, 0.1, 2.5],
  "claude-haiku-5-5": [0.1, 0.5, 0.01, 0.125],
};
