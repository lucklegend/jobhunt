import { lookupAnswer, norm, pickClearOption } from "../answers/lookup.js";
import type { Answer, Profile } from "../profile/schema.js";
import type { FieldFill, FieldKind, FieldSpec, FillPlan, FillSource, ProfileKey } from "./types.js";

export interface PlanInput {
  profile: Profile;
  answers: Answer[];
  resumePath: string;
}

interface ProfileRow {
  key: ProfileKey;
  /** Matched against the normalised label when the adapter did not tag the field. */
  patterns: RegExp[];
  /** Field kinds the label match is limited to. */
  kinds?: FieldKind[];
  value(input: Pick<PlanInput, "profile" | "resumePath">): string | undefined;
}

/** What a source offers for a field: values to try in order when the form has a fixed list, and the text to type otherwise. */
interface Candidate {
  source: FillSource;
  wanted: string[];
  text: string;
}

const LINK_KINDS: FieldKind[] = ["text", "url"];
const FILE_KINDS: FieldKind[] = ["file"];

/** Matches a label that asks for the link itself, not one that only mentions the site ("Experience with GitHub Actions"). */
function linkLabel(site: string): RegExp {
  return new RegExp(`^(link to )?(your )?(${site})([ :()/-]*(profile|account|page|url|link))*[ :()]*$`);
}

const PROFILE_ROWS = [
  { key: "firstName", patterns: [/^(legal )?first name$/], value: ({ profile }) => profile.name.first },
  { key: "lastName", patterns: [/^(legal )?(last|family) name$/, /^surname$/], value: ({ profile }) => profile.name.last },
  {
    key: "fullName",
    patterns: [/^(full )?name$/],
    value: ({ profile }) => joinParts([profile.name.first, profile.name.middle, profile.name.last], " "),
  },
  { key: "email", patterns: [/^e-?mail( address)?$/], value: ({ profile }) => profile.email },
  { key: "phone", patterns: [/^(phone|mobile)( number)?$/], value: ({ profile }) => profile.phone },
  { key: "linkedin", patterns: [linkLabel("linkedin")], kinds: LINK_KINDS, value: ({ profile }) => profile.links.linkedin },
  { key: "github", patterns: [linkLabel("github")], kinds: LINK_KINDS, value: ({ profile }) => profile.links.github },
  { key: "gitlab", patterns: [linkLabel("gitlab")], kinds: LINK_KINDS, value: ({ profile }) => profile.links.gitlab },
  {
    key: "portfolio",
    patterns: [linkLabel("portfolio( website| site)?|personal (website|site)|website")],
    kinds: LINK_KINDS,
    value: ({ profile }) => profile.links.portfolio,
  },
  { key: "city", patterns: [/^(current )?city$/], value: ({ profile }) => profile.location.city },
  {
    key: "location",
    patterns: [/^(current )?location$/],
    value: ({ profile }) => joinParts([profile.location.city, profile.location.province, profile.location.country], ", "),
  },
  { key: "country", patterns: [/^country( of residence)?$/], value: ({ profile }) => profile.location.country },
  { key: "currentCompany", patterns: [/^current (company|employer)( name)?$/], value: ({ profile }) => currentJob(profile)?.company },
  { key: "currentTitle", patterns: [/^current (job )?title$/], value: ({ profile }) => currentJob(profile)?.title },
  { key: "resume", patterns: [/^(resume|cv)\b/], kinds: FILE_KINDS, value: ({ resumePath }) => resumePath },
] satisfies ProfileRow[];

const CONSENT = new Set(["yes", "true", "agree", "accept", "i agree"]);

function joinParts(parts: (string | undefined)[], separator: string): string {
  return parts.filter((p) => p?.trim()).join(separator);
}

function currentJob(profile: Profile) {
  return profile.experience.find((e) => e.end === null);
}

/**
 * Decides what goes into each form field. Never guesses: a field with no stored value,
 * or whose value does not clearly fit, is reported as missing (required) or left blank.
 */
export function planFill<F extends FieldSpec>(fields: F[], input: PlanInput): FillPlan<F> {
  const fills: FieldFill<F>[] = [];
  const missingRequired: F[] = [];
  const leftBlank: F[] = [];
  for (const field of fields) {
    const candidate = findCandidate(field, input);
    const value = candidate && fitValue(field, candidate);
    if (value) fills.push({ field, value, source: candidate.source });
    else if (field.required) missingRequired.push(field);
    else leftBlank.push(field);
  }
  return { fills, missingRequired, leftBlank };
}

/**
 * The first source that has a value decides; if that value does not fit, later sources are not tried.
 * A tagged field whose profile value is missing can still be answered from answers.json, but not by its label.
 */
function findCandidate(field: FieldSpec, input: PlanInput): Candidate | undefined {
  const tagged = fromProfile(PROFILE_ROWS.find((row) => row.key === field.profileKey), input);
  if (tagged) return tagged;

  // A stored answer is text, never a file to upload.
  const match = field.kind === "file" ? undefined : lookupAnswer(field.label, input.answers);
  if (match) {
    const { id, answer, options = [] } = match.answer;
    return { source: { from: "answers", id }, wanted: [...options, answer], text: answer };
  }

  if (field.profileKey) return undefined;
  const label = norm(field.label);
  const rows: ProfileRow[] = PROFILE_ROWS;
  const row = rows.find((r) => (r.kinds?.includes(field.kind) ?? true) && r.patterns.some((p) => p.test(label)));
  return fromProfile(row, input);
}

function fromProfile(row: ProfileRow | undefined, input: PlanInput): Candidate | undefined {
  const text = row?.value(input);
  return row && text?.trim() ? { source: { from: "profile", key: row.key }, wanted: [text], text } : undefined;
}

/** The value to put in the field, or undefined when the candidate does not fit the field's kind. */
function fitValue(field: FieldSpec, { source, wanted, text }: Candidate): string | undefined {
  const isResume = source.from === "profile" && source.key === "resume";
  if (isResume !== (field.kind === "file")) return undefined;

  const typed = text.trim();
  switch (field.kind) {
    case "select":
    case "radio":
    case "checkboxes":
      return pickClearOption(wanted, field.options);
    case "combobox":
      return field.options.length ? pickClearOption(wanted, field.options) : typed;
    case "checkbox":
      return source.from === "answers" && CONSENT.has(norm(text)) ? "checked" : undefined;
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typed) ? typed : undefined;
    case "tel":
      return /^\+?[\d\s().-]+$/.test(typed) && typed.replace(/\D/g, "").length >= 7 ? typed : undefined;
    case "url":
      return /^https?:\/\//i.test(typed) && URL.canParse(typed) ? typed : undefined;
    case "number":
      return /^-?\d+(\.\d+)?$/.test(typed) ? typed : undefined;
    case "file":
    case "text":
    case "textarea":
      return typed;
  }
}
