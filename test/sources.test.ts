import { describe, expect, it } from "vitest";
import { parseAshby, parseGreenhouse, parseLever } from "../src/sources/ats.js";
import { parseArbeitnow, parseHimalayas, parseJobicy, parseRemoteOk, parseRemotive } from "../src/sources/boards.js";
import { htmlToText } from "../src/sources/util.js";

describe("htmlToText", () => {
  it("strips tags and decodes entities, including escaped HTML", () => {
    expect(htmlToText("<p>Use <b>Vue</b> &amp; Laravel</p><ul><li>PHP</li></ul>")).toBe("Use Vue & Laravel\n- PHP");
    expect(htmlToText("&lt;p&gt;Go &amp;amp; Node&lt;/p&gt;")).toBe("Go & Node");
  });
});

describe("board parsers", () => {
  it("Remotive", () => {
    const [j] = parseRemotive({
      jobs: [{ id: 1, url: "https://remotive.com/1", title: "Full Stack Dev", company_name: "A", candidate_required_location: "APAC", description: "<p>x</p>", publication_date: "2026-12-01" }],
    });
    expect(j).toMatchObject({ id: "1", source: "remotive", title: "Full Stack Dev", company: "A", location: "Remote - APAC", remote: true, description: "x" });
  });

  it("RemoteOK skips the legal notice and reads salary", () => {
    const jobs = parseRemoteOk([
      { legal: "notice" },
      { id: "9", position: "Backend Engineer", company: "B", location: "", salary_min: 60000, salary_max: 90000, description: "Go", date: "2026-12-02" },
    ]);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ location: "Remote - Worldwide", salary: { min: 60000, max: 90000, currency: "USD", period: "year" } });
  });

  it("Himalayas marks location limits", () => {
    const [j] = parseHimalayas({
      jobs: [{ guid: "g1", applicationLink: "https://h/1", title: "SDE", companyName: "C", locationRestrictions: ["United States"], minSalary: 100000, maxSalary: 0, currency: "usd", pubDate: 1765000000 }],
    });
    expect(j.location).toBe("Remote - United States only");
    expect(j.salary).toEqual({ min: 100000, max: undefined, currency: "USD", period: "year" });
  });

  it("Jobicy", () => {
    const [j] = parseJobicy({
      jobs: [{ id: 5, url: "https://j/5", jobTitle: "PHP Developer &amp; Lead", companyName: "D", jobGeo: "Philippines", annualSalaryMin: "50000", annualSalaryMax: "70000", salaryCurrency: "USD", jobDescription: "<p>Laravel</p>" }],
    });
    expect(j).toMatchObject({ title: "PHP Developer & Lead", location: "Remote - Philippines", salary: { min: 50000, max: 70000 } });
  });

  it("Arbeitnow keeps the remote flag", () => {
    const [a, b] = parseArbeitnow({
      data: [
        { slug: "a", company_name: "E", title: "Dev", remote: true, location: "Berlin", url: "https://a/a", description: "", created_at: 1765000000 },
        { slug: "b", company_name: "F", title: "Dev", remote: false, location: "Munich", url: "https://a/b", description: "" },
      ],
    });
    expect(a).toMatchObject({ remote: true, location: "Remote - Berlin only" });
    expect(b).toMatchObject({ remote: false, location: "Munich" });
  });
});

describe("ATS parsers", () => {
  it("Greenhouse", () => {
    const [j] = parseGreenhouse("acme", {
      jobs: [{ id: 7, title: "Frontend Engineer", absolute_url: "https://gh/7", location: { name: "Remote, APAC" }, content: "&lt;p&gt;Vue&lt;/p&gt;", company_name: "Acme" }],
    });
    expect(j).toMatchObject({ id: "acme:7", company: "Acme", location: "Remote, APAC", description: "Vue" });
  });

  it("Lever reads workplace type and salary range", () => {
    const [j] = parseLever("beta", [
      { id: "x", text: "Software Engineer", hostedUrl: "https://lever/x", categories: { location: "Manila" }, workplaceType: "hybrid", salaryRange: { min: 80000, max: 120000, currency: "PHP", interval: "per-month-salary" }, descriptionPlain: "Node", createdAt: 1765000000000 },
    ]);
    expect(j).toMatchObject({ remote: false, location: "Manila", salary: { min: 80000, max: 120000, currency: "PHP", period: "month" } });
  });

  it("Ashby reads compensation and skips unlisted jobs", () => {
    const jobs = parseAshby("gamma", {
      jobs: [
        { id: "1", title: "Backend Engineer", jobUrl: "https://ashby/1", location: "Remote", isRemote: true, descriptionPlain: "Go", compensation: { compensationTiers: [{ components: [{ compensationType: "Salary", minValue: 90000, maxValue: 130000, currencyCode: "USD", interval: "1 YEAR" }] }] } },
        { id: "2", title: "Hidden", jobUrl: "https://ashby/2", isListed: false },
      ],
    });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ remote: true, salary: { min: 90000, max: 130000, currency: "USD", period: "year" } });
  });
});
