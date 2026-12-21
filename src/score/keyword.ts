import type { Job } from "../match/prefilter.js";
import type { Profile } from "../profile/schema.js";
import type { JobScorer, Score } from "./score.js";

/** Common tech words in postings, used to spot skills the candidate lacks. */
const KNOWN_TECH = [
  "PHP", "Laravel", "Symfony", "Yii", "WordPress", "Joomla", "JavaScript", "TypeScript", "Vue", "Nuxt", "React", "Next.js",
  "Angular", "Svelte", "Node.js", "Express", "NestJS", "Go", "Golang", "Python", "Django", "FastAPI", "Flask", "Ruby", "Rails",
  "Java", "Spring", "Kotlin", "C#", ".NET", "Rust", "Elixir", "Scala", "MySQL", "PostgreSQL", "MongoDB", "Redis", "GraphQL",
  "REST", "Docker", "Kubernetes", "AWS", "GCP", "Azure", "Terraform", "Git", "Linux", "Tailwind", "jQuery",
];

/** Other ways postings write the candidate's skills (and some known tech). */
const ALIASES: Record<string, string[]> = {
  "Vue.js": ["vue", "vuejs", "vue.js"], Vue: ["vue", "vuejs", "vue.js"],
  "Node.js": ["node", "nodejs", "node.js"], "Nest.js": ["nestjs", "nest.js"], NestJS: ["nestjs", "nest.js"],
  "Express.js": ["express", "expressjs"], Express: ["express", "expressjs"],
  Go: ["go", "golang"], Golang: ["go", "golang"], "AWS EC2": ["aws", "ec2"], "REST APIs": ["rest", "restful"], REST: ["rest", "restful"],
  PostgreSQL: ["postgres", "postgresql"],
};

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const mentions = (text: string, word: string) =>
  new RegExp(`(^|[^a-z0-9])${escape(word.toLowerCase())}($|[^a-z0-9+#])`).test(text);
const termsFor = (skill: string) => (ALIASES[skill] ?? [skill]).map((t) => t.toLowerCase());

/**
 * Free scorer with no AI: compares the posting's tech words with the candidate's skills.
 * Cruder than a model (it can't tell "nice to have" from "required"), but costs nothing.
 */
export class KeywordScorer implements JobScorer {
  readonly name = "keyword matching";
  private skills: string[];
  private known: Set<string>;

  constructor(profile: Profile) {
    const s = profile.skills;
    this.skills = [...s.languages, ...s.frameworks, ...s.infra, ...s.cms, ...s.databases];
    this.known = new Set(this.skills.flatMap(termsFor));
  }

  async score(job: Job): Promise<Score> {
    const text = `${job.title}\n${job.description}`.toLowerCase();
    const matched = this.skills.filter((sk) => termsFor(sk).some((t) => mentions(text, t)));
    const missing = KNOWN_TECH.filter((t) => termsFor(t).some((a) => mentions(text, a)) && !termsFor(t).some((a) => this.known.has(a)));
    const total = matched.length + missing.length;
    const fit = total === 0 ? 50 : Math.round((100 * matched.length) / total);
    const level = fit >= 70 && matched.length >= 2 ? "qualified" : fit >= 40 && matched.length >= 1 ? "partial" : "not_fit";
    return {
      level,
      fit,
      matchedSkills: matched,
      missingSkills: missing,
      summary: total === 0 ? "No known tech skills mentioned; title matched." : `${matched.length} of ${total} tech skills in the posting match.`,
      concerns: [],
    };
  }
}
