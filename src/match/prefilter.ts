import type { Rules } from "../profile/schema.js";
import { checkLocation, hasWord } from "./location.js";

/** A job posting as collected from any source. */
export interface Job {
  id: string;
  source: string;
  url: string;
  title: string;
  company: string;
  /** Free-text location as the posting gives it, e.g. "Makati, Metro Manila" or "Remote - APAC". */
  location: string;
  /** True/false when the source says so; undefined when unknown. */
  remote?: boolean;
  salary?: { min?: number; max?: number; currency: string; period: "hour" | "month" | "year" };
  description: string;
  postedAt?: string;
}

export interface PrefilterResult {
  pass: boolean;
  reasons: string[];
}

const HOURS_PER_MONTH = 160;

/** Collapses spelling variants so "Front-End", "front end" and "frontend" compare equal. */
export function normalizeTitle(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9+#. ]+/g, " ")
    .replace(/\bfull\s*stack\b/g, "fullstack")
    .replace(/\bfront\s*end\b/g, "frontend")
    .replace(/\bback\s*end\b/g, "backend")
    .replace(/\s+/g, " ")
    .trim();
}

function checkTitle(job: Job, rules: Rules, reasons: string[]): boolean {
  const title = normalizeTitle(job.title);
  const excluded = rules.excludeTitleWords.find((w) => hasWord(title, normalizeTitle(w)));
  if (excluded) {
    reasons.push(`title contains excluded word "${excluded}"`);
    return false;
  }
  const target = rules.targetTitles.find((t) => hasWord(title, normalizeTitle(t)));
  if (!target) {
    reasons.push(`title "${job.title}" doesn't match any target title`);
    return false;
  }
  reasons.push(`title matches "${target}"`);
  return true;
}

/** Converts a posted salary to a monthly amount in the rules' currency. Undefined if it can't. */
export function monthlyInRulesCurrency(
  amount: number,
  currency: string,
  period: "hour" | "month" | "year",
  rules: Rules,
): number | undefined {
  const cur = currency.toUpperCase();
  const rate = cur === rules.salary.currency.toUpperCase() ? 1 : rules.salary.exchangeRates[cur];
  if (rate === undefined) return undefined;
  const perMonth = period === "year" ? amount / 12 : period === "hour" ? amount * HOURS_PER_MONTH : amount;
  return perMonth * rate;
}

function checkSalary(job: Job, rules: Rules, reasons: string[]): boolean {
  const s = job.salary;
  const top = s?.max ?? s?.min;
  if (!s || top === undefined) {
    reasons.push(rules.salary.applyWhenUnlisted ? "salary not listed" : "salary not listed, skipping");
    return rules.salary.applyWhenUnlisted;
  }
  const monthly = monthlyInRulesCurrency(top, s.currency, s.period, rules);
  if (monthly === undefined) {
    reasons.push(`no exchange rate for ${s.currency}; can't compare salary`);
    return rules.salary.applyWhenUnlisted;
  }
  const rounded = Math.round(monthly);
  if (monthly < rules.salary.minimumMonthly) {
    reasons.push(`pays up to ${rules.salary.currency} ${rounded}/month, below minimum ${rules.salary.minimumMonthly}`);
    return false;
  }
  reasons.push(`pays up to ${rules.salary.currency} ${rounded}/month`);
  return true;
}

/**
 * Cheap checks that run before Claude scores a job: title, location and salary.
 * Jobs that fail here never cost an API call.
 */
export function prefilter(job: Job, rules: Rules): PrefilterResult {
  const reasons: string[] = [];
  // Run every check so the reasons explain all problems, not just the first.
  const title = checkTitle(job, rules, reasons);
  const location = checkLocation(job, rules);
  reasons.push(location.reason);
  const salary = checkSalary(job, rules, reasons);
  return { pass: title && location.pass && salary, reasons };
}
