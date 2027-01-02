import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/ollama/client.js";
import { claudeExtractor, createExtractor, ollamaExtractor, type CreateMessage } from "../src/resume/extractors.js";

const req = { system: "SYSTEM", messages: [{ role: "user" as const, content: "resume text" }], attempt: 1 };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Fake Ollama: tags lists the given models; chat replies with `reply` and records each request body. */
function fakeOllama(models: string[], reply = "{}") {
  const chats: Record<string, unknown>[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("/api/tags")) return json({ models: models.map((name) => ({ name })) });
    const body: unknown = JSON.parse(String(init?.body));
    if (typeof body === "object" && body !== null) chats.push({ ...body });
    return json({ message: { content: reply } });
  };
  return { fetchImpl, chats };
}

function fakeClaude(content: { type: string; text?: string }[], stop_reason: string | null = "end_turn") {
  const calls: Parameters<CreateMessage>[0][] = [];
  const createMessage: CreateMessage = async (params) => {
    calls.push(params);
    return { content, stop_reason };
  };
  return { createMessage, calls };
}

describe("ollamaExtractor", () => {
  it("sends the schema without resumeFile, think:false and a larger context", async () => {
    const { fetchImpl, chats } = fakeOllama(["m:1"], '{"ok":true}');
    const extractor = createExtractor("ollama", { env: { JOBHUNT_OLLAMA_MODEL: "m:1" }, fetchImpl });
    const e = await extractor;
    expect(e.name).toBe("Ollama (m:1)");
    expect(e.sendsDataOffMachine).toBe(false);
    expect(await e.extract(req)).toBe('{"ok":true}');

    const body = chats[0];
    expect(body.think).toBe(false);
    expect(body.stream).toBe(false);
    expect(body.options).toEqual({ temperature: 0, num_ctx: 16384 });
    expect(body.messages).toEqual([{ role: "system", content: "SYSTEM" }, ...req.messages]);
    expect(body.format).toMatchObject({ required: expect.arrayContaining(["experience"]) });
    expect(body.format).not.toMatchObject({ required: expect.arrayContaining(["resumeFile"]) });
  });

  it("raises the temperature on retries", async () => {
    const { fetchImpl, chats } = fakeOllama(["m:1"]);
    const e = ollamaExtractor({ host: "http://h", model: "m:1", fetchImpl });
    await e.extract({ ...req, attempt: 2 });
    expect(chats[0].options).toEqual({ temperature: 0.3, num_ctx: 16384 });
  });
});

describe("ollamaExtractor destination", () => {
  function flag(host: string): boolean {
    return ollamaExtractor({ host, model: "m", fetchImpl: fakeOllama([]).fetchImpl }).sendsDataOffMachine;
  }

  it.each([
    "http://127.0.0.1:11434",
    "http://localhost:11434",
    "http://127.1.2.3",
    "http://[::1]:11434",
    "http://0.0.0.0:11434",
    "http://[::]:11434",
    "http://[::ffff:127.0.0.1]:11434",
  ])("keeps %s on this machine", (host) => {
    expect(flag(host)).toBe(false);
  });

  it.each([
    "http://192.168.1.20:11434",
    "https://ollama.example.com",
    "http://127.0.0.1.evil.com",
    "http://0.0.0.0.evil.com",
    "http://[::ffff:192.168.1.20]:11434",
    "not a url",
  ])("flags %s as leaving this machine", (host) => {
    expect(flag(host)).toBe(true);
  });

  it("resolves OLLAMA_HOST the way the client does, with or without scheme and port", async () => {
    const { fetchImpl } = fakeOllama(["qwen3:8b"]);
    const local = await createExtractor("ollama", { env: { OLLAMA_HOST: "localhost:11434" }, fetchImpl });
    expect(local.sendsDataOffMachine).toBe(false);
    const remote = await createExtractor("ollama", { env: { OLLAMA_HOST: "gpu-box" }, fetchImpl });
    expect(remote.sendsDataOffMachine).toBe(true);
    expect(remote.destination).toBe("Ollama at http://gpu-box");
  });

  it("names the Claude API as the Claude destination", () => {
    const { createMessage } = fakeClaude([]);
    expect(claudeExtractor({ createMessage, model: "m" }).destination).toBe("the Claude API");
  });
});

describe("claudeExtractor", () => {
  it("asks for structured output without a parse step", async () => {
    const { createMessage, calls } = fakeClaude([{ type: "text", text: "{}" }]);
    const e = claudeExtractor({ createMessage, model: "claude-test" });
    expect(e.name).toBe("Claude (claude-test)");
    expect(e.sendsDataOffMachine).toBe(true);
    await e.extract(req);
    expect(calls[0]).toMatchObject({ model: "claude-test", max_tokens: 8000, system: "SYSTEM", messages: req.messages });
    expect(calls[0].output_config?.format?.type).toBe("json_schema");
  });

  it("returns the first text block, skipping other blocks", async () => {
    const { createMessage } = fakeClaude([{ type: "thinking" }, { type: "text", text: "first" }, { type: "text", text: "second" }]);
    expect(await claudeExtractor({ createMessage, model: "m" }).extract(req)).toBe("first");
  });

  it("throws on a refusal, on max_tokens and on a reply with no text", async () => {
    const text = [{ type: "text", text: "{}" }];
    function run(content: { type: string; text?: string }[], stop: string): Promise<string> {
      return claudeExtractor({ createMessage: fakeClaude(content, stop).createMessage, model: "m" }).extract(req);
    }
    await expect(run(text, "refusal")).rejects.toThrow("declined");
    await expect(run(text, "max_tokens")).rejects.toThrow("cut off");
    await expect(run([{ type: "thinking" }], "end_turn")).rejects.toThrow("no text");
  });

  it("does not put resume text in its errors", async () => {
    const { createMessage } = fakeClaude([{ type: "text", text: "{}" }], "refusal");
    const err = await claudeExtractor({ createMessage, model: "m" })
      .extract({ ...req, messages: [{ role: "user", content: "SECRET-RESUME-TEXT" }] })
      .catch((e: unknown) => e);
    expect(String(err)).not.toContain("SECRET-RESUME-TEXT");
  });
});

describe("createExtractor", () => {
  it("defaults to Ollama", async () => {
    const { fetchImpl } = fakeOllama(["qwen3:8b"]);
    expect((await createExtractor(undefined, { env: {}, fetchImpl })).name).toBe("Ollama (qwen3:8b)");
  });

  it("follows JOBHUNT_SCORER from the environment", async () => {
    const { createMessage } = fakeClaude([]);
    const e = await createExtractor(undefined, { env: { JOBHUNT_SCORER: "claude", JOBHUNT_SCORE_MODEL: "claude-x" }, createMessage });
    expect(e.name).toBe("Claude (claude-x)");
  });

  it("uses Ollama for keyword and says so", async () => {
    const { fetchImpl } = fakeOllama(["qwen3:8b"]);
    const lines: string[] = [];
    const e = await createExtractor("keyword", { env: {}, fetchImpl, log: (l) => lines.push(l) });
    expect(e.name).toBe("Ollama (qwen3:8b)");
    expect(lines).toEqual(["JOBHUNT_SCORER=keyword has no AI model; using Ollama for the import."]);
  });

  it("does not fall back when Ollama is down or the model is missing", async () => {
    const down: FetchLike = async () => {
      throw new Error("ECONNREFUSED");
    };
    await expect(createExtractor("ollama", { env: {}, fetchImpl: down })).rejects.toThrow("set JOBHUNT_SCORER=claude");
    await expect(createExtractor("ollama", { env: {}, fetchImpl: fakeOllama([]).fetchImpl })).rejects.toThrow("ollama pull qwen3:8b");
  });

  it("rejects an unknown kind", async () => {
    await expect(createExtractor("gpt", { env: {} })).rejects.toThrow('Unknown JOBHUNT_SCORER "gpt". Use ollama, keyword or claude.');
  });
});
