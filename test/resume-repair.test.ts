import { describe, expect, it } from "vitest";
import { repairProfile } from "../src/resume/repair.js";
import { ResumeProfileSchema, type ResumeProfile } from "../src/resume/types.js";

const opts = { fallbackTimezone: "Europe/Lisbon" };

function validProfile() {
  return {
    name: { first: "Ana", middle: "Lim", last: "Reyes" },
    email: "ana.reyes@example.com",
    phone: "+63 900 111 2222",
    location: { city: "Testville", province: "Sample Province", country: "Philippines", postalCode: "1234", timezone: "Asia/Manila" },
    links: { linkedin: "https://www.linkedin.com/in/ana-reyes-test/", github: "https://github.com/ana-reyes-test" },
    headline: "Backend Developer",
    summary: "Builds APIs.",
    yearsOfExperience: 6,
    skills: { languages: ["TypeScript", "Go"], frameworks: ["Express"], infra: ["Docker"], cms: [], databases: ["PostgreSQL"] },
    experience: [
      { title: "Backend Developer", company: "Acme Test Co.", location: "Remote", start: "2021-03", end: null, highlights: ["Built the billing API."] },
      { title: "Junior Developer", company: "Sample Labs", location: "Testville", start: "2019-01", end: "2021-02", highlights: [] },
    ],
    education: [{ degree: "BS Computer Science", school: "Example State University", location: "Testville", start: 2014, end: 2018 }],
    certifications: [{ name: "Example Cloud Practitioner", date: "2022-05" }],
  } satisfies ResumeProfile;
}

describe("repairProfile", () => {
  it("returns a value that is not an object unchanged", () => {
    for (const raw of ["  some text ", null, 42, [{ name: " x " }]]) {
      expect(repairProfile(raw, opts)).toEqual({ value: raw, notes: [] });
    }
  });

  it("leaves a valid profile as it is, with no notes", () => {
    const raw = validProfile();
    expect(repairProfile(raw, opts)).toEqual({ value: validProfile(), notes: [] });
  });

  it("does not modify its input", () => {
    const raw = { ...validProfile(), phone: "  n/a ", links: { github: "github.com/ana" } };
    repairProfile(raw, opts);
    expect(raw).toEqual({ ...validProfile(), phone: "  n/a ", links: { github: "github.com/ana" } });
  });

  it("trims every string", () => {
    const raw = {
      ...validProfile(),
      name: { first: "  Ana ", last: "Reyes\n" },
      experience: [{ ...validProfile().experience[0], highlights: ["  Built the billing API.  "] }],
    };
    const { value } = repairProfile(raw, opts);
    expect(value).toHaveProperty("name", { first: "Ana", last: "Reyes" });
    expect(value).toHaveProperty("experience.0.highlights", ["Built the billing API."]);
  });

  it("keeps a lone word in a name field that could be a real name", () => {
    const raw = { ...validProfile(), name: { first: "None", middle: "Unknown", last: "Na" } };
    const { value, notes } = repairProfile(raw, opts);
    expect(value).toHaveProperty("name", { first: "None", middle: "Unknown", last: "Na" });
    expect(notes).toEqual([]);
  });

  it("still blanks unambiguous placeholders in name fields, with a note", () => {
    for (const placeholder of ["N/A", "n/a", "-", "(not specified)", "n.a.", "(none)", "Not provided"]) {
      const raw = { ...validProfile(), name: { first: "Ana", middle: placeholder, last: placeholder } };
      const { value, notes } = repairProfile(raw, opts);
      expect(value, placeholder).toHaveProperty("name", { first: "Ana", last: "" });
      expect(notes, placeholder).toEqual(["name.last was not in the resume; fill it in by hand"]);
    }
  });

  it("deletes optional fields that hold a placeholder", () => {
    const raw = {
      ...validProfile(),
      name: { first: "Ana", middle: "(not specified)", last: "Reyes" },
      location: { ...validProfile().location, province: "N/A", postalCode: null },
      links: { ...validProfile().links, gitlab: "None", portfolio: "-" },
    };
    const { value, notes } = repairProfile(raw, opts);
    expect(value).not.toHaveProperty("name.middle");
    expect(value).not.toHaveProperty("location.province");
    expect(value).not.toHaveProperty("location.postalCode");
    expect(value).toHaveProperty("links", validProfile().links);
    expect(notes).toEqual([]);
  });

  it("drops placeholders and repeats from string lists", () => {
    const raw = {
      ...validProfile(),
      skills: { ...validProfile().skills, languages: ["TypeScript", "typescript", "(not specified)", "Go", "N/A", "GO"], cms: ["none"] },
      experience: [{ ...validProfile().experience[0], highlights: ["Built the billing API.", "Not provided", "built the billing api."] }],
    };
    const { value } = repairProfile(raw, opts);
    expect(value).toHaveProperty("skills.languages", ["TypeScript", "Go"]);
    expect(value).toHaveProperty("skills.cms", []);
    expect(value).toHaveProperty("experience.0.highlights", ["Built the billing API."]);
  });

  it("drops list entries that are only placeholders", () => {
    const raw = {
      ...validProfile(),
      experience: [{ title: "Unknown", company: "-", location: "", start: "", end: null, highlights: [] }, ...validProfile().experience],
      education: [
        { degree: "(not specified)", school: "Not provided", location: "n/a", start: 2008, end: 2012 },
        ...validProfile().education,
      ],
      certifications: [{ name: "None", date: "2020-01" }, { name: "Example Scrum Basics", date: "(not available)" }],
    };
    const { value } = repairProfile(raw, opts);
    expect(value).toHaveProperty("experience", validProfile().experience);
    expect(value).toHaveProperty("education", validProfile().education);
    expect(value).toHaveProperty("certifications", [{ name: "Example Scrum Basics", date: "" }]);
  });

  it("blanks required fields that hold a placeholder and says so, but leaves email for validation", () => {
    const raw = {
      ...validProfile(),
      email: "not specified",
      phone: "Not provided",
      location: { ...validProfile().location, city: "unknown" },
      experience: [{ ...validProfile().experience[0], location: "N/A" }],
    };
    const { value, notes } = repairProfile(raw, opts);
    expect(value).toMatchObject({ email: "not specified", phone: "", location: { city: "" }, experience: [{ location: "" }] });
    expect(notes).toEqual([
      "phone was not in the resume; fill it in by hand",
      "location.city was not in the resume; fill it in by hand",
      "experience[0].location was not in the resume; fill it in by hand",
    ]);
  });

  it("adds https:// to links that lack it and removes links that are not web addresses", () => {
    const raw = {
      ...validProfile(),
      links: { linkedin: "linkedin.com/in/ana-reyes-test", github: "www.github.com/ana-reyes-test", portfolio: "my site" },
    };
    const { value, notes } = repairProfile(raw, opts);
    expect(value).toHaveProperty("links", {
      linkedin: "https://linkedin.com/in/ana-reyes-test",
      github: "https://www.github.com/ana-reyes-test",
    });
    expect(notes).toEqual([
      "links.linkedin had no https://; changed it to https://linkedin.com/in/ana-reyes-test",
      "links.github had no https://; changed it to https://www.github.com/ana-reyes-test",
      'links.portfolio "my site" is not a web address; removed it',
    ]);
  });

  it.each([
    ["2021-3", "2021-03"],
    ["2021/11", "2021-11"],
    ["3/2021", "2021-03"],
    ["03/2021", "2021-03"],
    ["Mar 2021", "2021-03"],
    ["Sept. 2019", "2019-09"],
    ["September, 2019", "2019-09"],
    ["may 2020", "2020-05"],
    ["2021", "2021"],
    ["13/2021", "13/2021"],
    ["Ma 2021", "Ma 2021"],
  ])("rewrites the experience date %j as %j", (date, expected) => {
    const raw = { ...validProfile(), experience: [{ ...validProfile().experience[1], start: date, end: date }] };
    const { value } = repairProfile(raw, opts);
    expect(value).toMatchObject({ experience: [{ start: expected, end: expected }] });
  });

  it.each(["Present", "current", "Now.", "(not specified)", "", null])("treats the end date %j as the current job", (end) => {
    const raw = { ...validProfile(), experience: [{ ...validProfile().experience[0], end }] };
    expect(repairProfile(raw, opts).value).toHaveProperty("experience.0.end", null);
  });

  it("turns numeric strings into numbers and rounds years of experience", () => {
    const raw = {
      ...validProfile(),
      yearsOfExperience: "6.6",
      education: [{ ...validProfile().education[0], start: "2014", end: " 2018 " }],
    };
    const { value } = repairProfile(raw, opts);
    expect(value).toMatchObject({ yearsOfExperience: 7, education: [{ start: 2014, end: 2018 }] });
    expect(repairProfile({ ...validProfile(), yearsOfExperience: 4.4 }, opts).value).toHaveProperty("yearsOfExperience", 4);
  });

  it.each(["(not specified)", "Philippine Time", "+08:00", null])("replaces the time zone %j with the fallback", (timezone) => {
    const raw = { ...validProfile(), location: { ...validProfile().location, timezone } };
    const { value, notes } = repairProfile(raw, opts);
    expect(value).toHaveProperty("location.timezone", "Europe/Lisbon");
    expect(notes).toEqual(["location.timezone was not a known time zone; set it to Europe/Lisbon"]);
  });

  it("makes a typical small-model reply valid", () => {
    const raw = {
      name: { first: "Ana", middle: "(not specified)", last: "Reyes" },
      email: "ana.reyes@example.com",
      phone: "+63 900 111 2222",
      location: { city: "Testville", province: "", country: "Philippines", postalCode: "(not specified)", timezone: "(not specified)" },
      links: { linkedin: "linkedin.com/in/ana-reyes-test", github: "github.com/ana-reyes-test", gitlab: "N/A" },
      headline: "Backend Developer ",
      summary: "Builds APIs.",
      yearsOfExperience: "5",
      skills: { languages: ["TypeScript", "(not specified)"], frameworks: [], infra: ["Docker", "docker"], cms: [], databases: [] },
      experience: [
        { title: "Backend Developer", company: "Acme Test Co.", location: "Remote", start: "Mar 2021", end: "Present", highlights: ["Built the billing API."] },
      ],
      education: [{ degree: "(not specified)", school: "(not specified)", location: "(not specified)", start: 2008, end: 2012 }],
      certifications: [],
    };
    const { value, notes } = repairProfile(raw, opts);
    expect(ResumeProfileSchema.safeParse(value).success).toBe(true);
    expect(notes).toHaveLength(3);
  });
});
