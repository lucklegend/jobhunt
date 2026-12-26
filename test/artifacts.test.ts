import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { artifactPaths, resolveResume, safeText, writeRecord, type AttemptRecord } from "../src/apply/artifacts.js";

const attempt = { localDay: "2026-12-25", attemptId: 7, ats: "lever", company: "Acme Inc.", title: "Web Developer" } as const;
const dayDir = resolve("d", "applications", "2026-12-25");

describe("artifactPaths", () => {
  it("names the three files of an attempt", () => {
    const base = join(dayDir, "7-lever-acme-inc-web-developer");
    expect(artifactPaths("d", attempt)).toEqual({
      record: `${base}.json`,
      screenshot: `${base}.png`,
      confirmation: `${base}.confirm.png`,
    });
  });

  it("keeps hostile company and title text inside the day folder", () => {
    const paths = artifactPaths("d", { ...attempt, company: "../../etc", title: 'CON<>:"|?*' });
    for (const path of Object.values(paths)) expect(dirname(path)).toBe(dayDir);
    expect(basename(paths.record, ".json")).toBe("7-lever-etc-con");
  });

  it("calls an empty slug job", () => {
    const paths = artifactPaths("d", { ...attempt, company: "日本", title: "../.." });
    expect(basename(paths.record)).toBe("7-lever-job.json");
  });

  it("cuts a long title to a 60 character slug", () => {
    const paths = artifactPaths("d", { ...attempt, company: "", title: "a".repeat(300) });
    expect(basename(paths.record)).toBe(`7-lever-${"a".repeat(60)}.json`);
  });

  it("refuses a day that leads out of the applications folder", () => {
    expect(() => artifactPaths("d", { ...attempt, localDay: "../.." })).toThrow(/outside/);
  });
});

describe("resolveResume", () => {
  it("resolves a file inside the data folder", () => {
    expect(resolveResume("d", "resume.pdf")).toBe(resolve("d", "resume.pdf"));
    expect(resolveResume("d", "docs/resume.pdf")).toBe(resolve("d", "docs", "resume.pdf"));
  });

  it("rejects a path that leaves the data folder, or is the folder itself", () => {
    for (const file of ["../x.pdf", "docs/../../x.pdf", "..", "", "."]) {
      expect(() => resolveResume("d", file)).toThrow(/inside/);
    }
  });

  it("rejects an absolute path, even one inside the data folder", () => {
    expect(() => resolveResume("d", resolve("x.pdf"))).toThrow(/relative/);
    expect(() => resolveResume("d", resolve("d", "resume.pdf"))).toThrow(/relative/);
  });

  it("rejects the other files of the data folder, which must never be sent to an employer", () => {
    for (const file of ["profile.json", "jobhunt.db", "resume.pdf.json"]) {
      expect(() => resolveResume("d", file)).toThrow(/PDF/);
    }
  });
});

describe("safeText", () => {
  it("removes the escape character from a terminal code", () => {
    expect(safeText("\u001b[2Jhi")).toBe("[2Jhi");
  });

  it("turns line breaks and C1 controls into spaces and keeps other text", () => {
    expect(safeText("\r\nDev\u009bops\u007f at Café\n")).toBe("Dev ops  at Café");
  });

  it("replaces direction overrides and Unicode line separators", () => {
    expect(safeText("Dev\u202eops\u2028at\u2066Acme")).toBe("Dev ops at Acme");
  });
});

describe("writeRecord", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "jobhunt-artifacts-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("creates the folder, round-trips the record and leaves no temp file", async () => {
    const record = {
      jobKey: "acme|web developer",
      ats: "lever",
      formUrl: "https://jobs.lever.co/acme/1/apply",
      mode: "dry_run",
      startedAt: "2026-12-25T01:00:00.000Z",
      finishedAt: "2026-12-25T01:00:30.000Z",
      outcome: "needs_review",
      reason: "required questions with no stored answer: Why us?",
      fields: [
        { label: "Email", kind: "email", required: true, options: [], value: "a@example.com", source: "profile:email" },
        { label: "Why us?", kind: "textarea", required: true, options: [], value: null, source: "missing" },
      ],
      missingRequired: ["Why us?"],
      blockedRequests: [],
    } satisfies AttemptRecord;
    const { record: path } = artifactPaths(dir, attempt);
    await writeRecord(path, record);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(record);
    expect(await readdir(dirname(path))).toEqual([basename(path)]);
  });
});
