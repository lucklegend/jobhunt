import { z } from "zod";

/** Structured version of the resume. Used to fill forms and to score jobs. */
export const ProfileSchema = z.object({
  name: z.object({ first: z.string(), middle: z.string().optional(), last: z.string() }),
  email: z.string().email(),
  phone: z.string(),
  location: z.object({
    city: z.string(),
    province: z.string().optional(),
    country: z.string(),
    postalCode: z.string().optional(),
    timezone: z.string(),
  }),
  links: z.object({
    linkedin: z.string().url().optional(),
    github: z.string().url().optional(),
    gitlab: z.string().url().optional(),
    portfolio: z.string().url().optional(),
  }),
  headline: z.string(),
  summary: z.string(),
  yearsOfExperience: z.number().int().nonnegative(),
  skills: z.object({
    languages: z.array(z.string()),
    frameworks: z.array(z.string()),
    infra: z.array(z.string()),
    cms: z.array(z.string()).default([]),
    databases: z.array(z.string()).default([]),
  }),
  experience: z.array(
    z.object({
      title: z.string(),
      company: z.string(),
      location: z.string(),
      start: z.string().regex(/^\d{4}-\d{2}$/, "use YYYY-MM"),
      end: z.string().regex(/^\d{4}-\d{2}$/, "use YYYY-MM").nullable(),
      highlights: z.array(z.string()),
    }),
  ),
  education: z.array(
    z.object({ degree: z.string(), school: z.string(), location: z.string(), start: z.number(), end: z.number() }),
  ),
  certifications: z.array(z.object({ name: z.string(), date: z.string() })).default([]),
  /** Path to the base resume PDF, relative to the data folder. */
  resumeFile: z.string(),
});
export type Profile = z.infer<typeof ProfileSchema>;

/**
 * Answers to questions that application forms ask again and again.
 * Each entry has regex patterns matched against the question text, and the answer to give.
 */
export const AnswerSchema = z.object({
  id: z.string(),
  patterns: z.array(z.string()).min(1),
  answer: z.string(),
  /** For yes/no or dropdown questions: preferred option labels, tried in order. */
  options: z.array(z.string()).optional(),
});
export const AnswersSchema = z.array(AnswerSchema);
export type Answer = z.infer<typeof AnswerSchema>;

/** What jobs to go after and how many applications to send. */
export const RulesSchema = z.object({
  targetTitles: z.array(z.string()).min(1),
  /** Words that, if in the title, mean skip (e.g. "intern", "manager"). */
  excludeTitleWords: z.array(z.string()).default([]),
  locations: z.object({
    remote: z.boolean(),
    /** Cities/regions where on-site or hybrid is OK. */
    onsiteOrHybrid: z.array(z.string()),
    /** Countries whose remote jobs are OK. Empty = any country. */
    remoteCountries: z.array(z.string()).default([]),
  }),
  salary: z.object({
    currency: z.string().length(3),
    minimumMonthly: z.number().positive(),
    /** How many units of `currency` one unit of each other currency is worth. */
    exchangeRates: z.record(z.string(), z.number().positive()),
    /** Apply when the posting lists no salary. */
    applyWhenUnlisted: z.boolean().default(true),
  }),
  /** Lowest match level that gets an application. */
  minimumMatch: z.enum(["qualified", "partial"]),
  dailyCap: z.number().int().positive().max(500),
  availability: z.string(),
});
export type Rules = z.infer<typeof RulesSchema>;
