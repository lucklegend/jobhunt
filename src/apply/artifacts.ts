import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ApplyMode, AtsName, AttemptOutcome, FormField, ProfileKey, SubmitResult } from "./types.js";

export type RecordField = Pick<FormField, "label" | "kind" | "required" | "options"> & {
  value: string | null;
  source: `profile:${ProfileKey}` | `answers:${string}` | "blank" | "missing";
  fillError?: string;
};

/** What one attempt saw and did; written as <attempt>.json next to its screenshots. */
export interface AttemptRecord {
  jobKey: string;
  ats: AtsName;
  formUrl: string;
  mode: ApplyMode;
  startedAt: string;
  finishedAt: string;
  outcome: AttemptOutcome;
  reason?: string;
  fields: RecordField[];
  /** Labels of the required fields that had no value. */
  missingRequired: string[];
  /** Dry run only. */
  blockedRequests?: string[];
  submitResult?: SubmitResult;
}

/** True when `target` is strictly below `dir`, after both are resolved. */
function isInside(dir: string, target: string): boolean {
  const rel = relative(resolve(dir), resolve(target));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Company and title come from the job posting, so only [a-z0-9-] survives into a file name. */
function slug(text: string): string {
  const cut = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-/, "").slice(0, 60);
  return cut.replace(/-$/, "") || "job";
}

/** The files of one attempt, under <dataDir>/applications/<localDay>/. */
export function artifactPaths(
  dataDir: string,
  a: { localDay: string; attemptId: number; ats: AtsName; company: string; title: string },
): { record: string; screenshot: string; confirmation: string } {
  const root = join(dataDir, "applications");
  const base = resolve(root, a.localDay, `${a.attemptId}-${a.ats}-${slug(`${a.company} ${a.title}`)}`);
  if (!isInside(root, base)) throw new Error(`Refusing to write outside ${root}`);
  return { record: `${base}.json`, screenshot: `${base}.png`, confirmation: `${base}.confirm.png` };
}

/** Writes the record through a temp file and a rename, creating the day's folder first. */
export async function writeRecord(path: string, record: AttemptRecord): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`);
  await rename(tmp, path);
}

/** The resume's absolute path. It has to be named relative to the data folder and stay inside it. */
export function resolveResume(dataDir: string, resumeFile: string): string {
  const path = resolve(dataDir, resumeFile);
  if (isAbsolute(resumeFile) || !isInside(dataDir, path)) {
    throw new Error(`The resume must be a relative path inside ${dataDir}, not "${safeText(resumeFile)}"`);
  }
  if (!/\.pdf$/i.test(path)) throw new Error(`The resume must be a PDF, not "${safeText(resumeFile)}"`);
  return path;
}

/** Makes remote text printable on one line: no terminal escape codes, and no direction overrides that disguise it. */
export function safeText(s: string): string {
  return s.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, " ").trim();
}
