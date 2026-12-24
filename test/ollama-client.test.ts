import { describe, expect, it } from "vitest";
import { checkOllama, ollamaChat, ollamaConfig, type FetchLike } from "../src/ollama/client.js";

function json(body: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(body), init);
}

describe("ollamaConfig", () => {
  it("adds http:// and drops a trailing slash", () => {
    expect(ollamaConfig({}, { OLLAMA_HOST: "127.0.0.1:11434/" }).host).toBe("http://127.0.0.1:11434");
    expect(ollamaConfig({ host: "https://ollama.test/" }, {}).host).toBe("https://ollama.test");
  });

  it("reads the model from the environment, and options win", () => {
    expect(ollamaConfig({}, { JOBHUNT_OLLAMA_MODEL: "llama3.1" }).model).toBe("llama3.1");
    expect(ollamaConfig({ model: "x" }, { JOBHUNT_OLLAMA_MODEL: "llama3.1" }).model).toBe("x");
    expect(ollamaConfig({}, {}).model).toBe("qwen3:8b");
  });
});

describe("checkOllama", () => {
  it("puts the hint in the not-running error", async () => {
    const fetchImpl: FetchLike = async () => {
      throw new Error("ECONNREFUSED");
    };
    await expect(checkOllama(ollamaConfig({ fetchImpl }, {}), "Try the hint.")).rejects.toThrow(
      "Ollama isn't running at http://127.0.0.1:11434. Try the hint.",
    );
  });

  it("accepts an installed model, with or without :latest", async () => {
    const fetchImpl: FetchLike = async () => json({ models: [{ name: "llama3.1:latest" }] });
    await expect(checkOllama(ollamaConfig({ fetchImpl, model: "llama3.1" }, {}), "")).resolves.toBeUndefined();
  });

  it("names the pull command for a missing model", async () => {
    const fetchImpl: FetchLike = async () => json({ models: [] });
    await expect(checkOllama(ollamaConfig({ fetchImpl, model: "qwen3:8b" }, {}), "")).rejects.toThrow(
      "Run: ollama pull qwen3:8b",
    );
  });
});

describe("ollamaChat", () => {
  const req = { messages: [{ role: "user" as const, content: "hi" }], format: { type: "object" } };

  it("sends the request body and returns the reply text", async () => {
    let body: Record<string, unknown> = {};
    const fetchImpl: FetchLike = async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return json({ message: { content: "{}" } });
    };
    const text = await ollamaChat(ollamaConfig({ fetchImpl, model: "m" }, {}), { ...req, options: { num_ctx: 1 } });
    expect(text).toBe("{}");
    expect(body).toMatchObject({ model: "m", stream: false, think: false, format: { type: "object" }, options: { num_ctx: 1 } });
  });

  it("throws on a non-OK status", async () => {
    const fetchImpl: FetchLike = async () => new Response("boom", { status: 500 });
    await expect(ollamaChat(ollamaConfig({ fetchImpl }, {}), req)).rejects.toThrow("Ollama returned HTTP 500: boom");
  });

  it("throws when the reply has no message", async () => {
    const fetchImpl: FetchLike = async () => json({ done: true });
    await expect(ollamaChat(ollamaConfig({ fetchImpl }, {}), req)).rejects.toThrow("Ollama sent an unexpected reply");
  });
});
