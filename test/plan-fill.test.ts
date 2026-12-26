import { describe, expect, it } from "vitest";
import answersJson from "../examples/answers.example.json" with { type: "json" };
import profileJson from "../examples/profile.example.json" with { type: "json" };
import { lookupAnswer, pickOption } from "../src/answers/lookup.js";
import { planFill } from "../src/apply/plan-fill.js";
import type { FieldSpec, FormField } from "../src/apply/types.js";
import { type Answer, AnswersSchema, ProfileSchema } from "../src/profile/schema.js";

const profile = ProfileSchema.parse(profileJson);
const answers = AnswersSchema.parse(answersJson);
const resumePath = "C:/data/resume.pdf";
const input = { profile, answers, resumePath };

function field(label: string, over: Partial<FieldSpec> = {}): FieldSpec {
  return { label, kind: "text", required: true, options: [], ...over };
}

function answer(id: string, pattern: string, text: string, options?: string[]): Answer {
  return { id, patterns: [pattern], answer: text, options };
}

/** The planned value and source of a single field, or undefined when it is unanswered. */
function planOne(f: FieldSpec, over: Partial<typeof input> = {}) {
  const [fill] = planFill([f], { ...input, ...over }).fills;
  return fill && { value: fill.value, source: fill.source };
}

describe("planFill sources and priority", () => {
  it("fills adapter-tagged fields from the profile", () => {
    const tagged = [
      field("Given", { profileKey: "firstName" }),
      field("Family", { profileKey: "lastName" }),
      field("Who are you", { profileKey: "fullName" }),
      field("Contact", { profileKey: "email", kind: "email" }),
      field("Call", { profileKey: "phone", kind: "tel" }),
      field("Where", { profileKey: "location" }),
      field("Org", { profileKey: "currentCompany" }),
      field("Role", { profileKey: "currentTitle" }),
      field("Attach", { profileKey: "resume", kind: "file" }),
    ];
    const plan = planFill(tagged, input);
    expect(plan.fills.map((f) => f.value)).toEqual([
      "Juan", "Dela Cruz", "Juan Dela Cruz", "you@example.com", "+63 900 000 0000",
      "City of San Fernando, Pampanga, Philippines", "Example Co.", "Web Developer", resumePath,
    ]);
    expect(plan.fills[0]?.source).toEqual({ from: "profile", key: "firstName" });
  });

  it("includes the middle name and leaves out empty location parts", () => {
    const other = {
      ...profile,
      name: { first: "Ana", middle: "Reyes", last: "Cruz" },
      location: { ...profile.location, province: "" },
    };
    expect(planOne(field("Full name"), { profile: other })?.value).toBe("Ana Reyes Cruz");
    expect(planOne(field("Location"), { profile: other })?.value).toBe("City of San Fernando, Philippines");
  });

  it("fills untagged questions through the label table", () => {
    expect(planOne(field("LinkedIn Profile"))).toEqual({
      value: "https://www.linkedin.com/in/your-name/",
      source: { from: "profile", key: "linkedin" },
    });
    expect(planOne(field("GitHub URL", { kind: "url" }))?.value).toBe("https://github.com/your-name");
    expect(planOne(field("Resume/CV", { kind: "file" }))?.value).toBe(resumePath);
    expect(planOne(field("Country", { kind: "select", options: ["Peru", "Philippines"] }))?.value).toBe("Philippines");
  });

  it("prefers answers.json over the label table", () => {
    const own = [answer("li", "linkedin", "https://linkedin.com/in/other")];
    expect(planOne(field("LinkedIn Profile"), { answers: own })).toEqual({
      value: "https://linkedin.com/in/other",
      source: { from: "answers", id: "li" },
    });
  });

  it("falls back to answers.json when a tagged field has no profile value", () => {
    const own = [answer("site", "portfolio", "https://example.com/work")];
    const tagged = field("Portfolio URL", { profileKey: "portfolio" });
    expect(planOne(tagged, { answers: own })).toEqual({
      value: "https://example.com/work",
      source: { from: "answers", id: "site" },
    });
    expect(planOne(tagged)).toBeUndefined();
    const blankPhone = { ...profile, phone: " " };
    const phone = field("Phone", { kind: "tel", profileKey: "phone" });
    expect(planOne(phone, { profile: blankPhone, answers: [answer("tel", "phone", "+63 911 111 1111")] })?.value).toBe("+63 911 111 1111");
  });

  it("does not use the label table for a tagged field with no profile value", () => {
    expect(planOne(field("LinkedIn", { profileKey: "portfolio" }))).toBeUndefined();
  });

  it("keeps the caller's field objects, so page fields keep their key", () => {
    const pageField: FormField = { key: "f3", label: "Email", kind: "email", required: true, options: [] };
    expect(planFill([pageField], input).fills[0]?.field.key).toBe("f3");
  });
});

describe("planFill required and optional fields", () => {
  it("separates unanswered required fields from optional ones", () => {
    const required = field("Why do you want to work here?", { kind: "textarea" });
    const optional = { ...required, required: false };
    expect(planFill([required, optional], input)).toEqual({ fills: [], missingRequired: [required], leftBlank: [optional] });
  });

  it("leaves a select unanswered when no option matches", () => {
    const select = field("When can you start?", { kind: "select", options: ["1 month", "3 months"] });
    expect(planFill([select], input).missingRequired).toEqual([select]);
  });

  it("checks a consent box only on a stored yes", () => {
    const consent = field("I agree to the privacy policy", { kind: "checkbox" });
    expect(planFill([consent], input).missingRequired).toEqual([consent]);
    expect(planOne(consent, { answers: [answer("privacy", "privacy policy", "Yes")] })?.value).toBe("checked");
    expect(planOne(consent, { answers: [answer("privacy", "privacy policy", "No")] })).toBeUndefined();
  });
});

describe("planFill never guesses", () => {
  it("has no current company or title when every job has ended", () => {
    const between = { ...profile, experience: profile.experience.map((e) => ({ ...e, end: "2024-01" })) };
    expect(planOne(field("Current company"), { profile: between })).toBeUndefined();
    expect(planOne(field("Org", { profileKey: "currentCompany" }), { profile: between })).toBeUndefined();
  });

  it.each([
    "Name of your previous employer",
    "First name of your referrer",
    "Current employer's industry",
    "Experience with GitHub Actions",
    "Describe your portfolio of projects",
  ])("does not fill %j from the profile", (label) => {
    expect(planOne(field(label), { answers: [] })).toBeUndefined();
  });

  it.each([
    ["url", "70000"],
    ["url", "javascript:alert(1)"],
    ["tel", "70000"],
    ["email", "70000"],
    ["number", "Immediately"],
    ["text", " "],
  ] as const)("does not put a misfit in a %s field: %j", (kind, text) => {
    expect(planOne(field("Anything", { kind }), { answers: [answer("any", "anything", text)] })).toBeUndefined();
  });

  it("does not try the label table when the matched answer does not fit", () => {
    const own = [answer("site", "website", "ask me")];
    const withSite = { ...profile, links: { portfolio: "https://example.com" } };
    expect(planOne(field("Website", { kind: "url" }), { profile: withSite })?.value).toBe("https://example.com");
    expect(planOne(field("Website", { kind: "url" }), { profile: withSite, answers: own })).toBeUndefined();
  });

  it("does not try answers.json when a tagged field's profile value does not fit", () => {
    const own = [answer("country", "country", "Peru")];
    const country = field("Country", { kind: "select", profileKey: "country", options: ["Peru", "Chile"] });
    expect(planOne(country, { answers: own })).toBeUndefined();
  });

  it("never gives a tagged file field a stored answer", () => {
    const own = [answer("resume", "resume", "C:/other.pdf")];
    expect(planOne(field("Resume", { kind: "file", profileKey: "resume" }), { answers: own, resumePath: "" })).toBeUndefined();
    expect(planOne(field("Resume", { kind: "file", profileKey: "portfolio" }), { answers: own })).toBeUndefined();
  });

  it("gives a file only to the resume field, and the resume path only to a file field", () => {
    const own = [answer("cover", "cover letter", "Dear team")];
    expect(planOne(field("Cover letter", { kind: "file" }), { answers: own })).toBeUndefined();
    expect(planOne(field("Email", { kind: "file", profileKey: "email" }))).toBeUndefined();
    expect(planOne(field("Resume", { kind: "textarea", profileKey: "resume" }))).toBeUndefined();
    expect(planOne(field("Cover letter", { kind: "textarea" }), { answers: own })?.value).toBe("Dear team");
  });

  it("picks an option only when it is the one clear match", () => {
    const pick = (text: string, options: string[]) =>
      planOne(field("Q", { kind: "radio", options }), { answers: [answer("q", "q", text)] })?.value;
    expect(pick("No", ["Not sure", "No, I do not"])).toBe("No, I do not");
    expect(pick("No", ["Not sure", "Yes"])).toBeUndefined();
    expect(pick("Yes", ["Yes, with sponsorship", "Yes, without sponsorship"])).toBeUndefined();
    expect(pick("Yes", ["Yes, later", "Yes"])).toBe("Yes");
    expect(pick("", ["Yes", "No"])).toBeUndefined();
  });

  it("types into a combobox whose options are not known yet, and matches them when they are", () => {
    const own = [answer("country", "country", "Philippines")];
    expect(planOne(field("Country", { kind: "combobox" }), { answers: own })?.value).toBe("Philippines");
    expect(planOne(field("Country", { kind: "combobox", options: ["Peru"] }), { answers: own })).toBeUndefined();
  });
});

describe("loose answer patterns", () => {
  // Known hazard: patterns are unanchored, so "rate" also matches "corporate". The recorded source keeps it visible.
  it("shows the answer id that filled the field", () => {
    const loose = [answer("salary", "rate", "70000")];
    const label = "Experience with corporate clients?";
    expect(lookupAnswer(label, loose)?.answer.id).toBe("salary");
    expect(planOne(field(label), { answers: loose })).toEqual({ value: "70000", source: { from: "answers", id: "salary" } });
  });
});

describe("pickOption", () => {
  it("tries wanted values in order, exact before prefix", () => {
    expect(pickOption(["PHP"], ["PHP (Peso)", "php"])).toBe("php");
    expect(pickOption(["C1", "Fluent"], ["Fluent speaker"])).toBe("Fluent speaker");
    expect(pickOption(["USD"], ["PHP"])).toBeUndefined();
  });
});
