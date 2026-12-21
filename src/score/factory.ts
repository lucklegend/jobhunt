import type { Profile, Rules } from "../profile/schema.js";
import { KeywordScorer } from "./keyword.js";
import { OllamaScorer } from "./ollama.js";
import { Scorer, type JobScorer } from "./score.js";

/**
 * Picks the scorer from JOBHUNT_SCORER: "ollama" (default), "keyword" or "claude".
 * If Ollama isn't ready, falls back to keyword matching so a run still produces results.
 */
export async function createScorer(profile: Profile, rules: Rules, kind = process.env.JOBHUNT_SCORER ?? "ollama"): Promise<JobScorer> {
  switch (kind) {
    case "claude":
      return new Scorer(profile, rules);
    case "keyword":
      return new KeywordScorer(profile);
    case "ollama": {
      const o = new OllamaScorer(profile, rules);
      try {
        await o.check();
        return o;
      } catch (e) {
        console.warn(`${(e as Error).message}\nUsing keyword matching for this run.`);
        return new KeywordScorer(profile);
      }
    }
    default:
      throw new Error(`Unknown JOBHUNT_SCORER "${kind}". Use ollama, keyword or claude.`);
  }
}
