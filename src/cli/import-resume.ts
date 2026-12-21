/**
 * Builds data/profile.json from data/resume.pdf with the configured model
 * (local Ollama by default, Claude when JOBHUNT_SCORER=claude).
 *   npm run import-resume                       # data/resume.pdf -> data/profile.json
 *   npm run import-resume -- --out <file>       # write somewhere else, e.g. to compare
 *   npm run import-resume -- --force            # replace a filled-in profile (old one kept as .bak)
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { createExtractor } from "../resume/extractors.js";
import { profileFromResume } from "../resume/import.js";
import { classifyExisting, saveProfile } from "../resume/output.js";
import { extractPdfText } from "../resume/pdf-text.js";

const dataDir = process.env.JOBHUNT_DATA ?? "data";
const { values: args } = parseArgs({
  options: { force: { type: "boolean", default: false }, out: { type: "string", default: join(dataDir, "profile.json") } },
});
const out = args.out;

function isMissingFile(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if (isMissingFile(err)) return undefined;
    throw err;
  }
}

async function run(): Promise<void> {
  // The guard runs first so a filled-in profile is refused before any slow model call.
  const example: unknown = JSON.parse(await readFile(new URL("../../examples/profile.example.json", import.meta.url), "utf8"));
  const existing = classifyExisting(await readIfExists(out), example);
  if (existing === "filled" && !args.force) {
    console.error(`${out} is already filled in. Use --force to replace it (the old file is kept as ${out}.bak), or --out <file> to write somewhere else.`);
    process.exit(1);
  }

  const pdfPath = join(dataDir, "resume.pdf");
  const bytes = await readFile(pdfPath).catch((err: unknown) => {
    if (!isMissingFile(err)) throw err;
    console.error(`Missing ${pdfPath}. Put your resume PDF there.`);
    process.exit(1);
  });
  const { text, pages } = await extractPdfText(new Uint8Array(bytes)).catch((err: unknown) => {
    throw new Error(`${pdfPath}: ${err instanceof Error ? err.message : String(err)}`);
  });
  console.log(`Read ${pdfPath} (${pages} pages, ${text.length} characters).`);

  const extractor = await createExtractor(undefined, { log: console.log });
  if (extractor.name.startsWith("Claude")) console.log("Your resume text will be sent to the Claude API.");
  console.log(`Reading your resume with ${extractor.name}; this can take a minute or two...`);

  const result = await profileFromResume(
    { text, resumeFile: "resume.pdf" },
    { extractor, today: new Date(), fallbackTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone, log: console.log },
  );

  if (!result.ok) {
    // A reply that was not JSON is kept as the model wrote it; anything else is the repaired object.
    const failedPath = join(dirname(out), "profile.import-failed.json");
    await writeFile(failedPath, typeof result.lastOutput === "string" ? result.lastOutput : `${JSON.stringify(result.lastOutput, null, 2)}\n`);
    console.error(`Could not build a valid profile after ${result.attempts} attempts:\n${result.errors}`);
    console.error(`The last reply is in ${failedPath}; fix it by hand if it is close. ${out} was not changed.`);
    process.exit(1);
  }

  const { backupPath } = await saveProfile(out, result.profile, { backup: existing === "filled" });
  if (backupPath) console.log(`Kept the old file as ${backupPath}.`);
  for (const note of result.notes) console.log(`  note: ${note}`);
  const { profile } = result;
  console.log(`Wrote ${out}: ${profile.name.first} ${profile.name.last}, ${profile.yearsOfExperience} years, ${profile.experience.length} jobs.`);
  console.log("Review it, then run npm run check-profile.");
}

try {
  await run();
} catch (err) {
  if (err instanceof Anthropic.AuthenticationError) {
    console.error("Claude API key missing or invalid. Set ANTHROPIC_API_KEY in .env.");
  } else {
    console.error(err instanceof Error ? err.message : String(err));
  }
  process.exit(1);
}
