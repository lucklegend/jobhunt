import { describe, expect, it } from "vitest";
import rulesJson from "../examples/rules.example.json" with { type: "json" };
import type { Job } from "../src/match/prefilter.js";
import { ProfileSchema, RulesSchema } from "../src/profile/schema.js";
import { createScorer } from "../src/score/factory.js";
import { KeywordScorer } from "../src/score/keyword.js";
import { OllamaScorer } from "../src/score/ollama.js";

const rules = RulesSchema.parse(rulesJson);
const profile = ProfileSchema.parse({
  name: { first: "A", last: "B" }, email: "a@example.com", phone: "1",
  location: { city: "San Fernando", country: "Philippines", timezone: "Asia/Manila" }, links: {},
  headline: "Full Stack Developer", summary: "x", yearsOfExperience: 12,
  skills: { languages: ["PHP", "JavaScript", "TypeScript", "Go"], frameworks: ["Laravel", "Vue.js", "Node.js"], infra: ["Docker", "AWS EC2"], cms: ["WordPress"], databases: ["MySQL"] },
  experience: [], education: [], resumeFile: "resume.pdf",
});
const job = (description: string, title = "Full Stack Developer"): Job => ({
  id: "1", source: "t", url: "https://x", title, company: "C", location: "Remote", description,
});

describe("KeywordScorer", () => {
  const k = new KeywordScorer(profile);

  it("rates a Laravel/Vue job as qualified", async () => {
    const s = await k.score(job("We use Laravel, Vue and MySQL on AWS with Docker."));
    expect(s.level).toBe("qualified");
    expect(s.matchedSkills).toEqual(expect.arrayContaining(["Laravel", "Vue.js", "MySQL", "Docker", "AWS EC2"]));
    expect(s.missingSkills).toEqual([]);
  });

  it("rates a mixed stack as partial and a foreign stack as not_fit", async () => {
    expect((await k.score(job("Node.js, TypeScript, React and PostgreSQL."))).level).toBe("partial");
    expect((await k.score(job("Java, Spring, Kotlin and Kubernetes."))).level).toBe("not_fit");
  });

  it("does not read 'go' inside other words, but knows golang", async () => {
    expect((await k.score(job("Good communication, goal-oriented."))).matchedSkills).not.toContain("Go");
    expect((await k.score(job("Backend in Golang."))).matchedSkills).toContain("Go");
  });
});

describe("OllamaScorer", () => {
  const rating = { level: "partial", fit: 65, matchedSkills: ["Vue.js"], missingSkills: ["React"], summary: "ok", concerns: [] };

  it("sends the schema and parses the reply", async () => {
    let body: any;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ message: { content: JSON.stringify(rating) } }));
    }) as typeof fetch;
    const o = new OllamaScorer(profile, rules, { model: "qwen3:8b", fetchImpl });
    expect(await o.score(job("React and Vue"))).toEqual(rating);
    expect(body.model).toBe("qwen3:8b");
    expect(body.format.required).toContain("level");
    // Without a limit, a model caught in a loop never finishes its reply.
    expect(body.options.num_predict).toBeGreaterThan(0);
    expect(body.messages[0].content).toContain("Full Stack Developer");
  });

  it("rejects malformed replies", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ message: { content: "not json" } }))) as unknown as typeof fetch;
    await expect(new OllamaScorer(profile, rules, { fetchImpl }).score(job("x"))).rejects.toThrow(/unusable/);
  });

  it("explains a missing model or a stopped Ollama", async () => {
    const noModel = (async () => new Response(JSON.stringify({ models: [{ name: "llama3:latest" }] }))) as unknown as typeof fetch;
    await expect(new OllamaScorer(profile, rules, { model: "qwen3:8b", fetchImpl: noModel }).check()).rejects.toThrow(/ollama pull qwen3:8b/);
    const down = (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
    await expect(new OllamaScorer(profile, rules, { fetchImpl: down }).check()).rejects.toThrow(/isn't running/);
  });
});

describe("createScorer", () => {
  it("falls back to keywords when Ollama is unreachable", async () => {
    const prev = process.env.OLLAMA_HOST;
    process.env.OLLAMA_HOST = "http://127.0.0.1:9";
    const s = await createScorer(profile, rules, "ollama");
    if (prev === undefined) delete process.env.OLLAMA_HOST;
    else process.env.OLLAMA_HOST = prev;
    expect(s.name).toBe("keyword matching");
  });
});
