import type { Rules } from "../profile/schema.js";
import type { Job } from "./prefilter.js";

export interface LocationResult {
  pass: boolean;
  reason: string;
}

/** Whole-word match; both sides are expected in lower case. */
export function hasWord(haystack: string, needle: string): boolean {
  return new RegExp(`(^|[^\\p{L}\\p{N}])${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "u").test(haystack);
}

const REMOTE = /\b(remote(ly)?|home[- ]based|work from home|wfh|anywhere|worldwide)\b/i;
/** "Anywhere in the US" names a place; "Anywhere" alone does not. */
const ANYWHERE_IN = /\banywhere (in|within)\b/g;
/** Says how the work is done, not where the person must live. */
const SETUP_WORDS =
  /\b(remote(ly)?|home[- ]based|work from home|wfh|fully|100%|first|friendly|only|based in|must reside in|residents? of|full[- ]time|part[- ]time|contract|position|role|job|the|in)(?![\p{L}\p{N}])/gu;
const UNRESTRICTED = /\b(worldwide|anywhere|global(ly)?)\b/;

/** What is left of a remote location once the work setup is removed: the places it is limited to, or "". */
function namedPlaces(location: string): string {
  return location
    .replace(ANYWHERE_IN, " ")
    .replace(SETUP_WORDS, " ")
    .replace(/[^\p{L}\p{N}.&]+/gu, " ")
    .trim();
}

/**
 * Whether the candidate may work from where they are. A posting can list several locations
 * ("Home based - EMEA; Office Based - Taipei"); one that suits is enough.
 */
export function checkLocation(job: Pick<Job, "location" | "remote">, { locations }: Pick<Rules, "locations">): LocationResult {
  const parts = job.location.toLowerCase().split(/[;/|]/);
  const isRemote = (part: string) => job.remote ?? REMOTE.test(part);
  const remoteParts = parts.filter(isRemote);
  const place = locations.onsiteOrHybrid.find((p) => parts.some((part) => !isRemote(part) && hasWord(part, p.toLowerCase())));
  if (place !== undefined) return { pass: true, reason: `on-site/hybrid in allowed area "${place}"` };
  if (!remoteParts.length) return { pass: false, reason: `on-site/hybrid in "${job.location}", outside allowed areas` };
  if (!locations.remote) return { pass: false, reason: "remote job, but remote is turned off" };

  // A bare "Remote" next to a named place ("Remote / London") most likely means remote from that place.
  const scope = remoteParts.some((part) => !namedPlaces(part)) ? parts : remoteParts;
  const places = scope.map(namedPlaces).filter(Boolean);
  const open =
    !locations.remoteCountries.length ||
    !places.length ||
    places.some((p) => UNRESTRICTED.test(p) || locations.remoteCountries.some((c) => hasWord(p, c.toLowerCase())));
  return open ? { pass: true, reason: "remote" } : { pass: false, reason: `remote but restricted to "${job.location}"` };
}
