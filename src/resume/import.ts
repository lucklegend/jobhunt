import { z } from "zod";
import { ProfileSchema, type Profile } from "../profile/schema.js";
import { feedbackMessage, resumeMessage, systemPrompt } from "./prompt.js";
import { repairProfile } from "./repair.js";
import type { ChatMessage, ProfileExtractor } from "./types.js";

export type ImportResult =
  | { ok: true; profile: Profile; notes: string[]; attempts: number }
  | { ok: false; errors: string; lastOutput: unknown; attempts: number };

/**
 * Asks the model for a profile, repairs its predictable mistakes and validates it, feeding the
 * validation errors back for up to `maxAttempts` tries. Transport errors (model not running,
 * HTTP or auth failures) are thrown, not retried.
 */
export async function profileFromResume(
  input: { text: string; resumeFile: string },
  deps: { extractor: ProfileExtractor; today: Date; fallbackTimezone: string; maxAttempts?: number; log?: (line: string) => void },
): Promise<ImportResult> {
  const maxAttempts = deps.maxAttempts ?? 3;
  const system = systemPrompt(deps.today);
  const resume: ChatMessage = { role: "user", content: resumeMessage(input.text) };
  let messages = [resume];
  let errors = "";
  let lastOutput: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const reply = await deps.extractor.extract({ system, messages, attempt });
    const json = parseJson(reply);
    let problems = 1;
    if (json.ok) {
      const repaired = repairProfile(json.value, { fallbackTimezone: deps.fallbackTimezone });
      const parsed = ProfileSchema.safeParse(
        isRecord(repaired.value) ? { ...repaired.value, resumeFile: input.resumeFile } : repaired.value,
      );
      if (parsed.success) return { ok: true, profile: parsed.data, notes: repaired.notes, attempts: attempt };
      errors = z.prettifyError(parsed.error);
      problems = parsed.error.issues.length;
      lastOutput = repaired.value;
    } else {
      errors = "Your reply was not valid JSON";
      lastOutput = reply;
    }
    if (attempt < maxAttempts) {
      deps.log?.(
        `Attempt ${attempt}/${maxAttempts} did not match the profile format (${problems} problem${problems === 1 ? "" : "s"}); retrying.`,
      );
    }
    // Only the latest reply is carried forward, so the model's context stays bounded.
    messages = [resume, { role: "assistant", content: reply }, { role: "user", content: feedbackMessage(errors) }];
  }
  return { ok: false, errors, lastOutput, attempts: maxAttempts };
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
