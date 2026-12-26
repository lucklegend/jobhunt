import type { Answer } from "../profile/schema.js";

export interface AnswerMatch {
  answer: Answer;
  /** The option to pick, when the form offers a fixed list. */
  option?: string;
}

/** Lowercases and collapses whitespace, so labels and options compare equal however a form spaces them. */
export const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** Picks the form option for the first wanted value that has one: an exact match, else a prefix match. */
export function pickOption(wanted: string[], formOptions: string[]): string | undefined {
  for (const w of wanted.map(norm)) {
    const hit = formOptions.find((o) => norm(o) === w) ?? formOptions.find((o) => norm(o).startsWith(w));
    if (hit) return hit;
  }
  return undefined;
}

/**
 * `pickOption`, minus the prefix matches that would be guesses: "No" is not "Not sure",
 * and "Yes" does not choose between "Yes, with sponsorship" and "Yes, without".
 */
export function pickClearOption(wanted: string[], formOptions: string[]): string | undefined {
  for (const w of wanted.map(norm).filter(Boolean)) {
    const fitting = formOptions.filter((o) => norm(o).startsWith(w) && !/^[\p{L}\p{N}]/u.test(norm(o).slice(w.length)));
    if (fitting.length === 1 || fitting.some((o) => norm(o) === w)) return pickOption([w], fitting);
  }
  return undefined;
}

/**
 * Finds the stored answer for a form question. Returns undefined when nothing matches,
 * so the caller can ask Claude or put the job in the review queue instead of guessing.
 */
export function lookupAnswer(question: string, answers: Answer[], formOptions?: string[]): AnswerMatch | undefined {
  const q = norm(question);
  const answer = answers.find((a) => a.patterns.some((p) => new RegExp(p, "i").test(q)));
  if (!answer) return undefined;
  if (!formOptions?.length) return { answer };

  const option = pickOption([...(answer.options ?? []), answer.answer], formOptions);
  // The form's options don't include anything we'd say: don't guess.
  return option ? { answer, option } : undefined;
}
