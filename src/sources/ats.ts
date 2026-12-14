/**
 * Company career sites hosted on common hiring systems (ATS). These all have public
 * job feeds per company, and their application forms are what step 3 fills in.
 * The list of companies to watch lives in data/companies.json.
 */
import type { Job } from "../match/prefilter.js";
import { getJson, htmlToText, periodFromInterval, salary, type Source } from "./util.js";

type Any = Record<string, any>;

export interface Companies {
  greenhouse: string[];
  lever: string[];
  ashby: string[];
}

// ---- Greenhouse: https://boards-api.greenhouse.io/v1/boards/{token}/jobs?content=true ----
export function parseGreenhouse(token: string, data: Any): Job[] {
  return (data.jobs ?? []).map((j: Any) => ({
    id: `${token}:${j.id}`,
    source: "greenhouse",
    url: j.absolute_url,
    title: j.title,
    company: j.company_name ?? token,
    location: j.location?.name ?? "",
    description: htmlToText(j.content),
    postedAt: j.first_published ?? j.updated_at,
  }));
}

// ---- Lever: https://api.lever.co/v0/postings/{company}?mode=json ----
export function parseLever(company: string, data: Any[]): Job[] {
  return data.map((j) => ({
    id: `${company}:${j.id}`,
    source: "lever",
    url: j.hostedUrl,
    title: j.text,
    company,
    location: [j.categories?.location, ...(j.categories?.allLocations ?? [])].filter(Boolean).join(" / "),
    remote: j.workplaceType ? j.workplaceType === "remote" : undefined,
    salary: j.salaryRange
      ? salary(j.salaryRange.min, j.salaryRange.max, j.salaryRange.currency, periodFromInterval(j.salaryRange.interval))
      : undefined,
    description: j.descriptionPlain ?? htmlToText(j.description),
    postedAt: j.createdAt ? new Date(j.createdAt).toISOString() : undefined,
  }));
}

// ---- Ashby: https://api.ashbyhq.com/posting-api/job-board/{org}?includeCompensation=true ----
export function parseAshby(org: string, data: Any): Job[] {
  return (data.jobs ?? [])
    .filter((j: Any) => j.isListed !== false)
    .map((j: Any) => {
      const comp = (j.compensation?.compensationTiers ?? [])
        .flatMap((t: Any) => t.components ?? [])
        .find((c: Any) => c.compensationType === "Salary");
      return {
        id: `${org}:${j.id}`,
        source: "ashby",
        url: j.jobUrl,
        title: j.title,
        company: org,
        location: [j.location, ...(j.secondaryLocations ?? []).map((l: Any) => l.location)].filter(Boolean).join(" / "),
        remote: j.isRemote ?? (j.workplaceType ? j.workplaceType === "Remote" : undefined),
        salary: comp ? salary(comp.minValue, comp.maxValue, comp.currencyCode, periodFromInterval(comp.interval)) : undefined,
        description: j.descriptionPlain ?? htmlToText(j.descriptionHtml),
        postedAt: j.publishedAt,
      };
    });
}

export function atsSources(companies: Companies): Source[] {
  return [
    ...companies.greenhouse.map((t) => ({
      name: `greenhouse:${t}`,
      fetchJobs: async () => parseGreenhouse(t, await getJson(`https://boards-api.greenhouse.io/v1/boards/${t}/jobs?content=true`)),
    })),
    ...companies.lever.map((c) => ({
      name: `lever:${c}`,
      fetchJobs: async () => parseLever(c, await getJson(`https://api.lever.co/v0/postings/${c}?mode=json`)),
    })),
    ...companies.ashby.map((o) => ({
      name: `ashby:${o}`,
      fetchJobs: async () =>
        parseAshby(o, await getJson(`https://api.ashbyhq.com/posting-api/job-board/${o}?includeCompensation=true`)),
    })),
  ];
}
