import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { AnswersSchema, ProfileSchema, RulesSchema, type Answer, type Profile, type Rules } from "./schema.js";

export interface Setup {
  profile: Profile;
  answers: Answer[];
  rules: Rules;
}

async function loadJson<T>(file: string, schema: z.ZodType<T>): Promise<T> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    throw new Error(`Missing ${file}. Copy it from examples/ and fill it in.`);
  }
  const parsed = schema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    throw new Error(`${file} is invalid:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

/** Loads profile.json, answers.json and rules.json from the data folder (default ./data). */
export async function loadSetup(dataDir = process.env.JOBHUNT_DATA ?? "data"): Promise<Setup> {
  const [profile, answers, rules] = await Promise.all([
    loadJson(join(dataDir, "profile.json"), ProfileSchema),
    loadJson(join(dataDir, "answers.json"), AnswersSchema),
    loadJson(join(dataDir, "rules.json"), RulesSchema),
  ]);
  return { profile, answers, rules };
}
