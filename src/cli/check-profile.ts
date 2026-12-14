import { access } from "node:fs/promises";
import { join } from "node:path";
import { loadSetup } from "../profile/load.js";

const dataDir = process.env.JOBHUNT_DATA ?? "data";

try {
  const { profile, answers, rules } = await loadSetup(dataDir);
  await access(join(dataDir, profile.resumeFile)).catch(() => {
    throw new Error(`Resume file ${join(dataDir, profile.resumeFile)} not found.`);
  });
  console.log(`Profile OK: ${profile.name.first} ${profile.name.last}, ${profile.yearsOfExperience} years, ${profile.experience.length} jobs`);
  console.log(`Answer bank: ${answers.length} answers`);
  console.log(`Targets: ${rules.targetTitles.length} titles; remote=${rules.locations.remote}; on-site/hybrid in ${rules.locations.onsiteOrHybrid.length} areas`);
  console.log(`Minimum salary: ${rules.salary.currency} ${rules.salary.minimumMonthly}/month; applying at "${rules.minimumMatch}" match or better; cap ${rules.dailyCap}/day`);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
