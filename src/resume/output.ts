import { constants } from "node:fs";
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

/** True for the error Node throws when a path does not exist. */
export function isMissingFile(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

function isExistingFile(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "EEXIST";
}

/** `profile.json` -> `profile.json.20261222-093015.bak`; no colons, so it is a valid Windows name. */
function backupName(path: string, now: Date, attempt: number): string {
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  return `${path}.${stamp}${attempt === 0 ? "" : `-${attempt}`}.bak`;
}

/**
 * Copies `path` to a timestamped .bak that no earlier backup can be overwritten by: a name that is already taken
 * gets a counter suffix. Returns undefined when there is no file to back up.
 */
async function backUp(path: string, now: Date): Promise<string | undefined> {
  for (let attempt = 0; ; attempt++) {
    const backupPath = backupName(path, now, attempt);
    try {
      await copyFile(path, backupPath, constants.COPYFILE_EXCL);
      return backupPath;
    } catch (err) {
      if (isMissingFile(err)) return undefined;
      if (!isExistingFile(err)) throw err;
    }
  }
}

/** Writes the profile through a temp file and a rename, keeping a timestamped .bak of the old file when asked. */
export async function saveProfile(
  path: string,
  profile: Profile,
  opts: { backup: boolean; now: Date },
): Promise<{ backupPath?: string }> {
  const backupPath = opts.backup ? await backUp(path, opts.now) : undefined;
  const tmp = `${path}.tmp`;
  await writeFile(tmp, `${JSON.stringify(profile, null, 2)}\n`);
  await rename(tmp, path);
  return { backupPath };
}
