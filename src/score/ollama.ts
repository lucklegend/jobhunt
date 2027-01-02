import { z } from "zod";
import { checkOllama, ollamaChat, ollamaConfig, type FetchLike, type OllamaConfig } from "../ollama/client.js";
import type { Job } from "../match/prefilter.js";
import type { Profile, Rules } from "../profile/schema.js";
import { jobMessage, ScoreSchema, systemPrompt, type JobScorer, type Score } from "./score.js";

const MAX_REPLY_TOKENS = 1024;

/**
 * Scores jobs with a model running locally in Ollama (https://ollama.com). Free; quality
 * and speed depend on the model and your hardware.
 */
export class OllamaScorer implements JobScorer {
  readonly model: string;
  private config: OllamaConfig;
  private system: string;
  private format = z.toJSONSchema(ScoreSchema);

  constructor(profile: Profile, rules: Rules, opts: { model?: string; host?: string; fetchImpl?: FetchLike } = {}) {
    this.config = ollamaConfig(opts);
    this.model = this.config.model;
    this.system = systemPrompt(profile, rules);
  }

  get name() {
    return `Ollama (${this.model})`;
  }

  /** Throws a readable error if Ollama isn't running or the model isn't pulled. */
  async check(): Promise<void> {
    await checkOllama(this.config, "Start the Ollama app, or set JOBHUNT_SCORER=keyword.");
  }

  async score(job: Job): Promise<Score> {
    const content = await ollamaChat(this.config, {
      format: this.format,
      // A rating takes under 500 tokens. Without a cap, a model caught in a loop never stops and blocks the run.
      options: { temperature: 0, num_predict: MAX_REPLY_TOKENS },
      messages: [
        { role: "system", content: this.system },
        { role: "user", content: `${jobMessage(job)}\n\nReply with the JSON rating only.` },
      ],
    });
    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch {
      raw = null;
    }
    const parsed = ScoreSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`Ollama gave an unusable rating for "${job.title}"`);
    return parsed.data;
  }
}
