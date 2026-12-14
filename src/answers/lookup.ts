import type { Answer } from "../profile/schema.js";

export interface AnswerMatch {
  answer: Answer;
  /** The option to pick, when the form offers a fixed list. */
  option?: string;
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Finds the stored answer for a form question. Returns undefined when nothing matches,
 * so the caller can ask Claude or put the job in the review queue instead of guessing.
 */
export function lookupAnswer(question: string, answers: Answer[], formOptions?: string[]): AnswerMatch | undefined {
  const q = norm(question);
  const answer = answers.find((a) => a.patterns.some((p) => new RegExp(p, "i").test(q)));
  if (!answer) return undefined;
  if (!formOptions?.length) return { answer };

  const wanted = [...(answer.options ?? []), answer.answer].map(norm);
  for (const w of wanted) {
    const hit = formOptions.find((o) => norm(o) === w) ?? formOptions.find((o) => norm(o).startsWith(w));
    if (hit) return { answer, option: hit };
  }
  // The form's options don't include anything we'd say: don't guess.
  return undefined;
}
