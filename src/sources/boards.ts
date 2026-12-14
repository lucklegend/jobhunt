/**
 * Public job board APIs that need no login. Each has a pure `parse*` function
 * (tested against saved samples) and a Source that fetches and parses.
 */
import type { Job } from "../match/prefilter.js";
import { getJson, htmlToText, periodFromInterval, salary, type Source } from "./util.js";

type Any = Record<string, any>;

// ---- Remotive: https://remotive.com/api/remote-jobs ----
export function parseRemotive(data: Any): Job[] {
  return (data.jobs ?? []).map((j: Any) => ({
    id: String(j.id),
    source: "remotive",
    url: j.url,
    title: j.title,
    company: j.company_name,
    location: `Remote - ${j.candidate_required_location || "Worldwide"}`,
    remote: true,
    description: htmlToText(j.description),
    postedAt: j.publication_date,
  }));
}
export const remotive: Source = {
  name: "remotive",
  fetchJobs: async () => parseRemotive(await getJson("https://remotive.com/api/remote-jobs?category=software-dev")),
};

// ---- RemoteOK: https://remoteok.com/api (first element is a legal notice) ----
export function parseRemoteOk(data: Any[]): Job[] {
  return data
    .filter((j) => j && j.id && j.position)
    .map((j) => ({
      id: String(j.id),
      source: "remoteok",
      url: j.url ?? `https://remoteok.com/remote-jobs/${j.id}`,
      title: j.position,
      company: j.company,
      location: `Remote - ${j.location || "Worldwide"}`,
      remote: true,
      salary: salary(j.salary_min, j.salary_max, "USD", "year"),
      description: htmlToText(j.description),
      postedAt: j.date,
    }));
}
export const remoteok: Source = {
  name: "remoteok",
  fetchJobs: async () => parseRemoteOk(await getJson("https://remoteok.com/api")),
};

// ---- Himalayas: https://himalayas.app/jobs/api ----
export function parseHimalayas(data: Any): Job[] {
  return (data.jobs ?? []).map((j: Any) => {
    const where: string[] = j.locationRestrictions ?? [];
    return {
      id: String(j.guid ?? j.applicationLink),
      source: "himalayas",
      url: j.applicationLink ?? j.guid,
      title: j.title,
      company: j.companyName,
      location: `Remote - ${where.length ? `${where.join(", ")} only` : "Worldwide"}`,
      remote: true,
      salary: salary(j.minSalary, j.maxSalary, j.currency ?? j.salaryCurrency, "year"),
      description: htmlToText(j.description ?? j.excerpt),
      postedAt: typeof j.pubDate === "number" ? new Date(j.pubDate * 1000).toISOString() : j.pubDate,
    };
  });
}
export const himalayas: Source = {
  name: "himalayas",
  async fetchJobs() {
    const jobs: Job[] = [];
    for (let offset = 0; offset < 400; offset += 20) {
      const page = parseHimalayas(await getJson(`https://himalayas.app/jobs/api?limit=20&offset=${offset}`));
      jobs.push(...page);
      if (page.length < 20) break;
    }
    return jobs;
  },
};

// ---- Jobicy: https://jobicy.com/api/v2/remote-jobs ----
export function parseJobicy(data: Any): Job[] {
  return (data.jobs ?? []).map((j: Any) => ({
    id: String(j.id),
    source: "jobicy",
    url: j.url,
    title: htmlToText(j.jobTitle),
    company: j.companyName,
    location: `Remote - ${j.jobGeo || "Anywhere"}`,
    remote: true,
    salary: salary(j.annualSalaryMin ?? j.salaryMin, j.annualSalaryMax ?? j.salaryMax, j.salaryCurrency, periodFromInterval(j.salaryPeriod ?? "year")),
    description: htmlToText(j.jobDescription ?? j.jobExcerpt),
    postedAt: j.pubDate,
  }));
}
export const jobicy: Source = {
  name: "jobicy",
  fetchJobs: async () =>
    parseJobicy(await getJson("https://jobicy.com/api/v2/remote-jobs?count=100&industry=dev")),
};

// ---- Arbeitnow: https://www.arbeitnow.com/api/job-board-api (mostly Europe; we keep remote ones) ----
export function parseArbeitnow(data: Any): Job[] {
  return (data.data ?? []).map((j: Any) => ({
    id: String(j.slug),
    source: "arbeitnow",
    url: j.url,
    title: j.title,
    company: j.company_name,
    location: j.remote ? `Remote - ${j.location || "Europe"} only` : j.location,
    remote: Boolean(j.remote),
    description: htmlToText(j.description),
    postedAt: typeof j.created_at === "number" ? new Date(j.created_at * 1000).toISOString() : j.created_at,
  }));
}
export const arbeitnow: Source = {
  name: "arbeitnow",
  fetchJobs: async () => parseArbeitnow(await getJson("https://www.arbeitnow.com/api/job-board-api")),
};

export const boardSources: Source[] = [remotive, remoteok, himalayas, jobicy, arbeitnow];
