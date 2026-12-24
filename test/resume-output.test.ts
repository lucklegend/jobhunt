import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import example from "../examples/profile.example.json" with { type: "json" };
import { ProfileSchema } from "../src/profile/schema.js";
import { classifyExisting, saveProfile } from "../src/resume/output.js";

const profile = ProfileSchema.parse(example);
const now = new Date("2026-12-22T09:30:15Z");

describe("classifyExisting", () => {
  it("treats a missing file as missing", () => {
    expect(classifyExisting(undefined, example)).toBe("missing");
  });

  it("treats blank text as a placeholder", () => {
    expect(classifyExisting("  \n\t", example)).toBe("placeholder");
    expect(classifyExisting("", example)).toBe("placeholder");
  });

  it("treats an untouched example copy as a placeholder, whatever its formatting", () => {
    expect(classifyExisting(JSON.stringify(example), example)).toBe("placeholder");
    expect(classifyExisting(JSON.stringify(example, null, 4), example)).toBe("placeholder");
  });

  it("treats an edited profile as filled", () => {
    const edited = { ...example, phone: "+1 555 0100" };
    expect(classifyExisting(JSON.stringify(edited), example)).toBe("filled");
  });

  it("treats broken JSON as filled", () => {
    expect(classifyExisting('{ "name": ', example)).toBe("filled");
    expect(classifyExisting("not json at all", example)).toBe("filled");
  });
});

describe("saveProfile", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "jobhunt-output-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("writes a new file that parses back to the profile and leaves no temp file", async () => {
    const path = join(dir, "profile.json");
    const result = await saveProfile(path, profile, { backup: false, now });
    const text = await readFile(path, "utf8");
    expect(result.backupPath).toBeUndefined();
    expect(text.endsWith("\n")).toBe(true);
    expect(ProfileSchema.parse(JSON.parse(text))).toEqual(profile);
    expect(await readdir(dir)).toEqual(["profile.json"]);
  });

  it("keeps the old content in a timestamped .bak when asked", async () => {
    const path = join(dir, "profile.json");
    await writeFile(path, "old hand-written content");
    const result = await saveProfile(path, profile, { backup: true, now });
    expect(result.backupPath).toBe(`${path}.20261222-093015.bak`);
    expect(await readFile(`${path}.20261222-093015.bak`, "utf8")).toBe("old hand-written content");
    expect(ProfileSchema.parse(JSON.parse(await readFile(path, "utf8")))).toEqual(profile);
  });

  it("never overwrites an earlier backup, even from the same second", async () => {
    const path = join(dir, "profile.json");
    await writeFile(path, "hand-filled original");
    const first = await saveProfile(path, profile, { backup: true, now });
    const imported = await readFile(path, "utf8");
    const second = await saveProfile(path, { ...profile, yearsOfExperience: 99 }, { backup: true, now });
    expect(first.backupPath).not.toBe(second.backupPath);
    expect(await readFile(first.backupPath ?? "", "utf8")).toBe("hand-filled original");
    expect(await readFile(second.backupPath ?? "", "utf8")).toBe(imported);
  });

  it("makes no backup when there is nothing to back up", async () => {
    const path = join(dir, "profile.json");
    const result = await saveProfile(path, profile, { backup: true, now });
    expect(result.backupPath).toBeUndefined();
    expect(await readdir(dir)).toEqual(["profile.json"]);
  });

  it("overwrites without a backup when not asked", async () => {
    const path = join(dir, "profile.json");
    await writeFile(path, "old");
    await saveProfile(path, profile, { backup: false, now });
    expect(await readdir(dir)).toEqual(["profile.json"]);
  });
});
