import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { z } from "zod";
import { checkOllama, isLoopbackHost, ollamaChat, ollamaConfig, type FetchLike, type OllamaConfig } from "../ollama/client.js";
import { DEFAULT_SCORE_MODEL } from "../score/score.js";
import { ResumeProfileSchema, type ProfileExtractor } from "./types.js";

/** The slice of `client.messages.create` the Claude extractor needs; the SDK method is assignable to it. */
export type CreateMessage = (params: MessageCreateParamsNonStreaming) => Promise<{
  content: ReadonlyArray<{ type: string; text?: string }>;
  stop_reason: string | null;
}>;

const ollamaFormat = z.toJSONSchema(ResumeProfileSchema);

export function ollamaExtractor(config: OllamaConfig): ProfileExtractor {
  return {
    name: `Ollama (${config.model})`,
    sendsDataOffMachine: !isLoopbackHost(config.host),
    destination: `Ollama at ${config.host}`,
    extract(req) {
      return ollamaChat(config, {
        messages: [{ role: "system", content: req.system }, ...req.messages],
        format: ollamaFormat,
        // The default context can silently cut off a long resume plus a retry turn.
        options: { temperature: req.attempt === 1 ? 0 : 0.3, num_ctx: 16384 },
      });
    },
  };
}

/** Uses `create` rather than `parse`, which throws on invalid output; the caller validates and retries. */
export function claudeExtractor(deps: { createMessage: CreateMessage; model: string }): ProfileExtractor {
  return {
    name: `Claude (${deps.model})`,
    sendsDataOffMachine: true,
    destination: "the Claude API",
    async extract(req) {
      const response = await deps.createMessage({
        model: deps.model,
        max_tokens: 8000,
        system: req.system,
        messages: req.messages,
        output_config: { format: zodOutputFormat(ResumeProfileSchema) },
      });
      if (response.stop_reason === "refusal") throw new Error("Claude declined to read the resume");
      if (response.stop_reason === "max_tokens") throw new Error("Claude's reply was cut off before the profile was complete");
      for (const block of response.content) {
        if (block.type === "text" && typeof block.text === "string") return block.text;
      }
      throw new Error("Claude sent no text reply");
    },
  };
}

export interface ExtractorDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  /** Replaces the Anthropic client, which is otherwise only created when the kind is "claude". */
  createMessage?: CreateMessage;
  log?: (line: string) => void;
}

/** Picks the model from JOBHUNT_SCORER. "keyword" has no AI, so it uses Ollama; there is no keyword fallback. */
export async function createExtractor(kind?: string, deps: ExtractorDeps = {}): Promise<ProfileExtractor> {
  const env = deps.env ?? process.env;
  const log = deps.log ?? console.log;
  switch (kind ?? env.JOBHUNT_SCORER ?? "ollama") {
    case "claude": {
      const createMessage = deps.createMessage ?? anthropicCreateMessage();
      return claudeExtractor({ createMessage, model: env.JOBHUNT_SCORE_MODEL ?? DEFAULT_SCORE_MODEL });
    }
    case "keyword":
      log("JOBHUNT_SCORER=keyword has no AI model; using Ollama for the import.");
      return ollamaChecked(deps, env);
    case "ollama":
      return ollamaChecked(deps, env);
    default:
      throw new Error(`Unknown JOBHUNT_SCORER "${kind ?? env.JOBHUNT_SCORER}". Use ollama, keyword or claude.`);
  }
}

async function ollamaChecked(deps: ExtractorDeps, env: NodeJS.ProcessEnv): Promise<ProfileExtractor> {
  const config = ollamaConfig({ fetchImpl: deps.fetchImpl }, env);
  await checkOllama(config, "Start the Ollama app, or set JOBHUNT_SCORER=claude to use Claude.");
  return ollamaExtractor(config);
}

function anthropicCreateMessage(): CreateMessage {
  const client = new Anthropic();
  return (params) => client.messages.create(params);
}
