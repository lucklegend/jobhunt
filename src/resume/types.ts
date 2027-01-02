import type { z } from "zod";
import { ProfileSchema } from "../profile/schema.js";

/** What the model is asked to produce: the profile without `resumeFile`, which the importer sets itself. */
export const ResumeProfileSchema = ProfileSchema.omit({ resumeFile: true });
export type ResumeProfile = z.infer<typeof ResumeProfileSchema>;

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ExtractRequest {
  system: string;
  messages: ChatMessage[];
  /** 1-based; extractors may vary sampling on retries. */
  attempt: number;
}

/** Turns resume text into a profile with some AI model. */
export interface ProfileExtractor {
  readonly name: string;
  /** True when the resume text leaves this machine, so the CLI must say so before sending it. */
  readonly sendsDataOffMachine: boolean;
  /** Where the resume text goes, for the notice shown when it leaves this machine. */
  readonly destination: string;
  /** Returns the model's raw reply, which should be profile JSON but is not trusted to be. */
  extract(req: ExtractRequest): Promise<string>;
}
