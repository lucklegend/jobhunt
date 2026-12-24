import { z } from "zod";

/** The global `fetch` is assignable to this, and so is a plain async function in a test. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export const DEFAULT_OLLAMA_MODEL = "qwen3:8b";

export interface OllamaConfig {
  host: string;
  model: string;
  fetchImpl: FetchLike;
}

export interface OllamaMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

const TagsReply = z.object({ models: z.array(z.object({ name: z.string() })).default([]) });
const ChatReply = z.object({ message: z.object({ content: z.string() }) });

export function ollamaConfig(opts: Partial<OllamaConfig> = {}, env: NodeJS.ProcessEnv = process.env): OllamaConfig {
  let host = (opts.host ?? env.OLLAMA_HOST ?? "http://127.0.0.1:11434").replace(/\/$/, "");
  if (!/^https?:\/\//.test(host)) host = `http://${host}`;
  return {
    host,
    model: opts.model ?? env.JOBHUNT_OLLAMA_MODEL ?? DEFAULT_OLLAMA_MODEL,
    fetchImpl: opts.fetchImpl ?? ((url, init) => fetch(url, init)),
  };
}

/**
 * True when `host` (a URL as `ollamaConfig` resolves it) points at this machine: localhost, 127.0.0.0/8,
 * ::1, 127.x written as an IPv4-mapped IPv6 address, or the unspecified address 0.0.0.0 / ::.
 * Ollama's docs tell users to set OLLAMA_HOST=0.0.0.0 so the server listens on every interface, and a
 * client connecting to the unspecified address reaches this machine (or fails), so it never sends data away.
 */
export function isLocalHost(host: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(host).hostname;
  } catch {
    return false;
  }
  // URL normalises the forms: "127.1" -> "127.0.0.1", "0" -> "0.0.0.0", "[::ffff:127.0.0.1]" -> "[::ffff:7f00:1]".
  return (
    hostname === "localhost" ||
    hostname === "[::1]" ||
    hostname === "0.0.0.0" ||
    hostname === "[::]" ||
    /^127(\.\d{1,3}){3}$/.test(hostname) ||
    /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(hostname)
  );
}

/** Throws a readable error if Ollama isn't running or the model isn't pulled. */
export async function checkOllama(config: OllamaConfig, hint: string): Promise<void> {
  let res: Response;
  try {
    res = await config.fetchImpl(`${config.host}/api/tags`);
  } catch {
    throw new Error(`Ollama isn't running at ${config.host}. ${hint}`);
  }
  const tags = TagsReply.safeParse(await res.json());
  if (!tags.success) throw new Error("Ollama sent an unexpected reply");
  const want = config.model.includes(":") ? config.model : `${config.model}:latest`;
  if (!tags.data.models.some((m) => m.name === want)) {
    throw new Error(`Ollama model ${config.model} isn't installed. Run: ollama pull ${config.model}`);
  }
}

/** Sends one non-streaming chat request constrained to a JSON schema and returns the reply text. */
export async function ollamaChat(
  config: OllamaConfig,
  req: { messages: OllamaMessage[]; format: Record<string, unknown>; options?: Record<string, number> },
): Promise<string> {
  const res = await config.fetchImpl(`${config.host}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: config.model,
      stream: false,
      think: false,
      format: req.format,
      options: req.options,
      messages: req.messages,
    }),
  });
  if (!res.ok) throw new Error(`Ollama returned HTTP ${res.status}: ${await res.text()}`);
  const reply = ChatReply.safeParse(await res.json());
  if (!reply.success) throw new Error("Ollama sent an unexpected reply");
  return reply.data.message.content;
}
