import { z } from "zod";
import type { Job } from "../match/prefilter.js";
import type { Profile, Rules } from "../profile/schema.js";
import { jobMessage, ScoreSchema, systemPrompt, type JobScorer, type Score } from "./score.js";

/**
 * Scores jobs with a model running locally in Ollama (https://ollama.com). Free; quality
 * and speed depend on the model and your hardware.
 */
export class OllamaScorer implements JobScorer {
  readonly model: string;
  private host: string;
  private system: string;
  private format = z.toJSONSchema(ScoreSchema);
  private fetchImpl: typeof fetch;

  constructor(profile: Profile, rules: Rules, opts: { model?: string; host?: string; fetchImpl?: typeof fetch } = {}) {
    this.model = opts.model ?? process.env.JOBHUNT_OLLAMA_MODEL ?? "qwen3:8b";
    let host = (opts.host ?? process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434").replace(/\/$/, "");
    if (!/^https?:\/\//.test(host)) host = `http://${host}`;
    this.host = host;
    this.system = systemPrompt(profile, rules);
    this.fetchImpl = opts.fetchImpl ?? ((...a) => fetch(...a));
  }

  get name() {
    return `Ollama (${this.model})`;
  }

  /** Throws a readable error if Ollama isn't running or the model isn't pulled. */
  async check(): Promise<void> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.host}/api/tags`);
    } catch {
      throw new Error(`Ollama isn't running at ${this.host}. Start the Ollama app, or set JOBHUNT_SCORER=keyword.`);
    }
    const { models = [] } = (await res.json()) as { models?: { name: string }[] };
    const want = this.model.includes(":") ? this.model : `${this.model}:latest`;
    if (!models.some((m) => m.name === want)) {
      throw new Error(`Ollama model ${this.model} isn't installed. Run: ollama pull ${this.model}`);
    }
  }

  async score(job: Job): Promise<Score> {
    const res = await this.fetchImpl(`${this.host}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        stream: false,
        think: false,
        format: this.format,
        options: { temperature: 0 },
        messages: [
          { role: "system", content: this.system },
          { role: "user", content: `${jobMessage(job)}\n\nReply with the JSON rating only.` },
        ],
      }),
    });
    if (!res.ok) throw new Error(`Ollama returned HTTP ${res.status}: ${await res.text()}`);
    const body = (await res.json()) as { message?: { content?: string } };
    let raw: unknown;
    try {
      raw = JSON.parse(body.message?.content ?? "null");
    } catch {
      raw = null;
    }
    const parsed = ScoreSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`Ollama gave an unusable rating for "${job.title}"`);
    return parsed.data;
  }
}
