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

  it("rejects a remote job that names only other places, however it is worded", () => {
    for (const location of ["Remote, United States", "Remote - Canada", "Remote, Canada; Remote, United States", "Home based - EMEA", "Remote - Europe,  Israel", "Anywhere in the US", "Remote / London", "Remote - Malaysia"]) {
      expect(prefilter(job({ location }), rules).pass, location).toBe(false);
      expect(prefilter(job({ location, remote: true }), rules).pass, `${location} (flagged remote)`).toBe(false);
    }
  });

  it("accepts a remote job open to the candidate's region or to everyone", () => {
    for (const location of ["Remote", "Fully remote", "Remote, Global", "Remote, APAC", "Home based - Worldwide", "Remote - Argentina, Philippines only", "Home Based - Americas; Home Based - APAC", "Remote - APAC,  EMEA,  Canada", "Anywhere"]) {
      expect(prefilter(job({ location }), rules).pass, location).toBe(true);
    }
    expect(prefilter(job({ location: "", remote: true }), rules).pass).toBe(true);
  });

  it("judges each listed location by its own setup", () => {
    expect(prefilter(job({ location: "Home based - EMEA; Office Based - Makati, Philippines" }), rules).pass).toBe(true);
    expect(prefilter(job({ location: "Home based - EMEA; Office Based - Taipei, Taiwan" }), rules).pass).toBe(false);
  });

  it("accepts any country when remoteCountries is empty", () => {
    const open = { ...rules, locations: { ...rules.locations, remoteCountries: [] } };
    expect(prefilter(job({ location: "Remote, United States" }), open).pass).toBe(true);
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
