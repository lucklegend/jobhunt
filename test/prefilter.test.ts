import { describe, expect, it } from "vitest";
import rulesJson from "../examples/rules.example.json" with { type: "json" };
import { normalizeTitle, prefilter, type Job } from "../src/match/prefilter.js";
import { RulesSchema } from "../src/profile/schema.js";

const rules = RulesSchema.parse(rulesJson);
const job = (over: Partial<Job>): Job => ({
  id: "1", source: "test", url: "https://example.com", title: "Full-Stack Developer",
  company: "Acme", location: "Remote", description: "", ...over,
});

describe("normalizeTitle", () => {
  it("collapses spelling variants", () => {
    expect(normalizeTitle("Front-End Engineer")).toBe("frontend engineer");
    expect(normalizeTitle("Full Stack / Back end Dev")).toBe("fullstack backend dev");
  });
});

describe("prefilter", () => {
  it("passes a remote full stack job with no salary", () => {
    const r = prefilter(job({}), rules);
    expect(r.pass).toBe(true);
  });

  it("matches title variants", () => {
    for (const title of ["Senior Backend Engineer", "Front End Developer", "Software Development Engineer II", "Laravel Developer", "SDE III", "Junior Web Developer", "QA Automation Engineer", "SDET"]) {
      expect(prefilter(job({ title }), rules).pass, title).toBe(true);
    }
  });

  it("rejects unrelated and excluded titles", () => {
    expect(prefilter(job({ title: "Data Analyst" }), rules).pass).toBe(false);
    expect(prefilter(job({ title: "Web Development Intern" }), rules).pass).toBe(false);
    expect(prefilter(job({ title: "Engineering Manager, Backend" }), rules).pass).toBe(false);
  });

  it("accepts on-site in Manila or Pampanga, rejects Cebu", () => {
    expect(prefilter(job({ location: "Makati City, Metro Manila", remote: false }), rules).pass).toBe(true);
    expect(prefilter(job({ location: "Clark Freeport, Pampanga", remote: false }), rules).pass).toBe(true);
    expect(prefilter(job({ location: "Cebu City", remote: false }), rules).pass).toBe(false);
  });

  it("rejects remote jobs restricted to other countries", () => {
    expect(prefilter(job({ location: "Remote - US only" }), rules).pass).toBe(false);
    expect(prefilter(job({ location: "Remote (APAC only)" }), rules).pass).toBe(true);
  });

  it("compares salary in PHP per month", () => {
    const low = job({ salary: { min: 40000, max: 60000, currency: "PHP", period: "month" } });
    const usd = job({ salary: { min: 30000, max: 42000, currency: "USD", period: "year" } }); // 42000*58/12 = 203,000
    const hourly = job({ salary: { max: 5, currency: "USD", period: "hour" } }); // 5*160*58 = 46,400
    expect(prefilter(low, rules).pass).toBe(false);
    expect(prefilter(usd, rules).pass).toBe(true);
    expect(prefilter(hourly, rules).pass).toBe(false);
  });
});
