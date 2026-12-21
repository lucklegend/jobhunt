import { copyFile, rename, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { Profile } from "../profile/schema.js";

export type ExistingProfile = "missing" | "placeholder" | "filled";

/**
 * Says whether an existing profile.json may be replaced without --force.
 * Anything except a missing file, a blank file or an untouched copy of the example counts as
 * filled, broken JSON included, so a half-edited file is never replaced by accident.
 */
export function classifyExisting(text: string | undefined, example: unknown): ExistingProfile {
  if (text === undefined) return "missing";
  if (text.trim() === "") return "placeholder";
  try {
    if (isDeepStrictEqual(JSON.parse(text), example)) return "placeholder";
  } catch {
    // Unreadable JSON is still the user's work.
  }
  return "filled";
}

/** Writes the profile through a temp file and a rename, keeping a .bak of the old file when asked. */
export async function saveProfile(path: string, profile: Profile, opts: { backup: boolean }): Promise<{ backupPath?: string }> {
  let backupPath: string | undefined;
  if (opts.backup) {
    try {
      await copyFile(path, `${path}.bak`);
      backupPath = `${path}.bak`;
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
    }
  }
  const tmp = `${path}.tmp`;
  await writeFile(tmp, `${JSON.stringify(profile, null, 2)}\n`);
  await rename(tmp, path);
  return { backupPath };
}
