import { z } from "zod";
import { isRecord } from "./is-record.js";

/** "-" and "()" normalise to "", so they are covered by the empty string. */
const PLACEHOLDERS = new Set(["", "n/a", "n.a", "na", "none", "null", "unknown", "not specified", "not provided", "not available"]);
const ONGOING = new Set(["present", "current", "now"]);
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const UrlSchema = z.string().url();

/**
 * Fixes the predictable mistakes small models make when filling in a profile: padded strings,
 * placeholder text like "(not specified)", links without https://, dates like "Mar 2021",
 * numbers sent as strings and made-up time zones. Anything it can't fix is left for
 * validation to report, so the model gets a chance to correct it.
 */
export function repairProfile(raw: unknown, opts: { fallbackTimezone: string }): { value: unknown; notes: string[] } {
  if (!isRecord(raw)) return { value: raw, notes: [] };
  const profile = trimRecord(raw);
  const notes: string[] = [];

  requireStrings(profile, ["phone", "headline", "summary"], "", notes);
  if (isRecord(profile.name)) {
    dropPlaceholders(profile.name, ["middle"], isNamePlaceholder);
    requireStrings(profile.name, ["first", "last"], "name.", notes, isNamePlaceholder);
  }
  if (isRecord(profile.location)) {
    dropPlaceholders(profile.location, ["province", "postalCode"]);
    requireStrings(profile.location, ["city", "country"], "location.", notes);
    if (!isTimeZone(profile.location.timezone)) {
      profile.location.timezone = opts.fallbackTimezone;
      notes.push(`location.timezone was not a known time zone; set it to ${opts.fallbackTimezone}`);
    }
  }
  if (isRecord(profile.links)) repairLinks(profile.links, notes);
  if (isRecord(profile.skills)) {
    for (const [key, list] of Object.entries(profile.skills)) {
      if (Array.isArray(list)) profile.skills[key] = cleanList(list);
    }
  }
  const years = numeric(profile.yearsOfExperience);
  if (years !== undefined) profile.yearsOfExperience = Math.round(years);

  if (Array.isArray(profile.experience)) {
    const jobs = profile.experience.filter((job) => !(isRecord(job) && isPlaceholder(job.title) && isPlaceholder(job.company)));
    for (const [i, job] of jobs.entries()) {
      if (!isRecord(job)) continue;
      requireStrings(job, ["title", "company", "location"], `experience[${i}].`, notes);
      if (Array.isArray(job.highlights)) job.highlights = cleanList(job.highlights);
      if (typeof job.start === "string") job.start = yearMonth(job.start);
      if (isPlaceholder(job.end) || isOngoing(job.end)) job.end = null;
      else if (typeof job.end === "string") job.end = yearMonth(job.end);
    }
    profile.experience = jobs;
  }
  if (Array.isArray(profile.education)) {
    const schools = profile.education.filter((school) => !(isRecord(school) && isPlaceholder(school.degree) && isPlaceholder(school.school)));
    for (const [i, school] of schools.entries()) {
      if (!isRecord(school)) continue;
      requireStrings(school, ["degree", "school", "location"], `education[${i}].`, notes);
      const start = numeric(school.start);
      if (start !== undefined) school.start = start;
      const end = numeric(school.end);
      if (end !== undefined) school.end = end;
    }
    profile.education = schools;
  }
  if (Array.isArray(profile.certifications)) {
    const certs = profile.certifications.filter((cert) => !(isRecord(cert) && isPlaceholder(cert.name)));
    for (const cert of certs) {
      if (isRecord(cert) && isPlaceholder(cert.date)) cert.date = "";
    }
    profile.certifications = certs;
  }
  return { value: profile, notes };
}

function trimRecord(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).map(([key, v]) => [key, trimStrings(v)]));
}

function trimStrings(v: unknown): unknown {
  if (typeof v === "string") return v.trim();
  if (Array.isArray(v)) return v.map(trimStrings);
  if (isRecord(v)) return trimRecord(v);
  return v;
}

/** Lower-cased, without surrounding punctuation, so "(Not specified)." reads as "not specified". */
function normalise(s: string): string {
  return s.toLowerCase().replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "");
}

function isPlaceholder(v: unknown): boolean {
  return v === null || (typeof v === "string" && PLACEHOLDERS.has(normalise(v)));
}

/**
 * Like isPlaceholder, but for a person's name: a lone word of letters ("Na", "None", "Null") may be
 * a real name, so it is kept. Punctuated forms ("N/A", "(none)", "-") and phrases are still placeholders.
 */
function isNamePlaceholder(v: unknown): boolean {
  if (typeof v === "string" && /^\p{L}+$/u.test(v)) return false;
  return isPlaceholder(v);
}

function isOngoing(v: unknown): boolean {
  return typeof v === "string" && ONGOING.has(normalise(v));
}

/** Deletes optional fields the model filled with a placeholder. */
function dropPlaceholders(record: Record<string, unknown>, keys: string[], test = isPlaceholder): void {
  for (const key of keys) {
    if (test(record[key])) delete record[key];
  }
}

/** Blanks required fields the model filled with a placeholder, and says so. */
function requireStrings(record: Record<string, unknown>, keys: string[], path: string, notes: string[], test = isPlaceholder): void {
  for (const key of keys) {
    if (!test(record[key])) continue;
    record[key] = "";
    notes.push(`${path}${key} was not in the resume; fill it in by hand`);
  }
}

/** Drops placeholders and repeats (ignoring case), keeping the first spelling. */
function cleanList(list: unknown[]): unknown[] {
  const seen = new Set<string>();
  return list.filter((item) => {
    if (isPlaceholder(item)) return false;
    if (typeof item !== "string") return true;
    const key = item.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function repairLinks(links: Record<string, unknown>, notes: string[]): void {
  for (const [key, link] of Object.entries(links)) {
    if (isPlaceholder(link)) {
      delete links[key];
      continue;
    }
    if (typeof link !== "string") continue;
    let url = link;
    if (!/^[a-z][a-z\d+.-]*:\/\//i.test(url) && /^[a-z\d-]+(\.[a-z\d-]+)+(\/\S*)?$/i.test(url)) {
      url = `https://${url}`;
      notes.push(`links.${key} had no https://; changed it to ${url}`);
    }
    if (UrlSchema.safeParse(url).success) {
      links[key] = url;
    } else {
      delete links[key];
      notes.push(`links.${key} "${link}" is not a web address; removed it`);
    }
  }
}

/** Accepts named zones only; Intl also takes offsets like "+08:00", which are not IANA zones. */
function isTimeZone(v: unknown): boolean {
  if (typeof v !== "string" || /^[+-]/.test(v)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: v });
    return true;
  } catch {
    return false;
  }
}

/** Rewrites YYYY-M, YYYY/MM, MM/YYYY and "Mar 2021" / "March 2021" as YYYY-MM; anything else is returned as is. */
function yearMonth(date: string): string {
  const iso = /^(\d{4})[-/](\d{1,2})$/.exec(date);
  if (iso) return formatYearMonth(iso[1], Number(iso[2])) ?? date;
  const us = /^(\d{1,2})\/(\d{4})$/.exec(date);
  if (us) return formatYearMonth(us[2], Number(us[1])) ?? date;
  const named = /^([a-z]+)\.?,?\s+(\d{4})$/i.exec(date);
  if (named) {
    const word = named[1].toLowerCase();
    const month = MONTHS.findIndex((name) => word.length >= 3 && name.startsWith(word)) + 1;
    return formatYearMonth(named[2], month) ?? date;
  }
  return date;
}

function formatYearMonth(year: string, month: number): string | undefined {
  if (month < 1 || month > 12) return undefined;
  return `${year}-${String(month).padStart(2, "0")}`;
}

/** A number, or a string holding one; undefined for anything else. */
function numeric(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\d+(\.\d+)?$/.test(v)) return Number(v);
  return undefined;
}
