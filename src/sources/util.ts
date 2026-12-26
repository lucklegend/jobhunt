import type { Job } from "../match/prefilter.js";

export interface Source {
  name: string;
  fetchJobs(): Promise<Job[]>;
}

export const USER_AGENT = "jobhunt/0.1 (personal job search tool)";

export async function getJson<T = unknown>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" } });
  if (!res.ok) throw new Error(`${url} returned HTTP ${res.status}`);
  return (await res.json()) as T;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };

/** Turns an HTML job description into readable plain text. */
export function htmlToText(html: string | undefined | null): string {
  if (!html) return "";
  const decoded = html.replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, e: string) => ENTITIES[e] ?? "");
  return decoded
    .replace(/<\s*(br|\/p|\/li|\/h\d|\/div)\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, e: string) => ENTITIES[e] ?? "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*/g, "\n\n")
    .trim();
}

const num = (v: unknown): number | undefined => {
  const n = typeof v === "string" ? Number(v.replace(/[^0-9.]/g, "")) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** Builds a Job salary from min/max values, or undefined when neither is usable. */
export function salary(
  min: unknown,
  max: unknown,
  currency: string | undefined | null,
  period: "hour" | "month" | "year",
): Job["salary"] {
  const lo = num(min);
  const hi = num(max);
  if (lo === undefined && hi === undefined) return undefined;
  return { min: lo, max: hi, currency: (currency || "USD").toUpperCase(), period };
}

export const periodFromInterval = (s: string | undefined | null): "hour" | "month" | "year" =>
  /hour/i.test(s ?? "") ? "hour" : /month/i.test(s ?? "") ? "month" : "year";
