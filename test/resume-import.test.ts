import { describe, expect, it } from "vitest";
import { profileFromResume } from "../src/resume/import.js";
import type { ExtractRequest, ProfileExtractor, ResumeProfile } from "../src/resume/types.js";

const RESUME_TEXT = "Ana Reyes\nBackend Developer\nana.reyes@example.com";
const input = { text: RESUME_TEXT, resumeFile: "resume.pdf" };

function validProfile() {
  return {
    name: { first: "Ana", last: "Reyes" },
    email: "ana.reyes@example.com",
    phone: "+63 900 111 2222",
    location: { city: "Testville", country: "Philippines", timezone: "Asia/Manila" },
    links: { github: "https://github.com/ana-reyes-test" },
    headline: "Backend Developer",
    summary: "Builds APIs.",
    yearsOfExperience: 5,
    skills: { languages: ["TypeScript"], frameworks: ["Express"], infra: ["Docker"], cms: [], databases: ["PostgreSQL"] },
    experience: [
      { title: "Backend Developer", company: "Acme Test Co.", location: "Remote", start: "2021-03", end: null, highlights: ["Built the billing API."] },
    ],
    education: [{ degree: "BS Computer Science", school: "Example State University", location: "Testville", start: 2014, end: 2018 }],
    certifications: [],
  } satisfies ResumeProfile;
}

/** Answers each request with the next queued reply and records what it was asked. */
function fakeExtractor(replies: string[]) {
  const requests: ExtractRequest[] = [];
  const extractor: ProfileExtractor = {
    name: "Fake",
    sendsDataOffMachine: false,
    destination: "nowhere",
    async extract(req) {
      requests.push(req);
      const reply = replies.shift();
      if (reply === undefined) throw new Error("The fake extractor ran out of replies");
      return reply;
    },
  };
  return { extractor, requests };
}

function setup(replies: string[]) {
  const fake = fakeExtractor(replies);
  const logged: string[] = [];
  const deps = {
    extractor: fake.extractor,
    today: new Date(2026, 11, 21),
    fallbackTimezone: "Europe/Lisbon",
    log: (line: string) => logged.push(line),
  };
  return { ...fake, logged, deps };
}

describe("profileFromResume", () => {
  it("returns the first valid reply with resumeFile set from the input", async () => {
    const { deps, requests, logged } = setup([JSON.stringify(validProfile())]);
    const result = await profileFromResume(input, deps);

    expect(result).toEqual({ ok: true, profile: { ...validProfile(), resumeFile: "resume.pdf" }, notes: [], attempts: 1 });
    expect(requests).toHaveLength(1);
    expect(requests[0].attempt).toBe(1);
    expect(requests[0].system).toContain("Today is 2026-12-21.");
    expect(requests[0].messages).toEqual([{ role: "user", content: expect.stringContaining(RESUME_TEXT) }]);
    expect(logged).toEqual([]);
  });

  it("feeds validation errors back and accepts the corrected reply", async () => {
    const bad = JSON.stringify({ ...validProfile(), experience: [{ ...validProfile().experience[0], start: "2021" }] });
    const { deps, requests, logged } = setup([bad, JSON.stringify(validProfile())]);
    const result = await profileFromResume(input, deps);

    expect(result).toMatchObject({ ok: true, attempts: 2 });
    expect(requests).toHaveLength(2);
    expect(requests[1].attempt).toBe(2);
    const [resume, assistant, feedback] = requests[1].messages;
    expect(requests[1].messages).toHaveLength(3);
    expect(resume).toEqual(requests[0].messages[0]);
    expect(assistant).toEqual({ role: "assistant", content: bad });
    expect(feedback.role).toBe("user");
    expect(feedback.content).toContain("experience");
    expect(logged).toEqual(["Attempt 1/3 did not match the profile format (1 problem); retrying."]);
  });

  it("gives up after three replies that are not JSON", async () => {
    const { deps, requests, logged } = setup(["Sure! Here is the profile.", "not json", "{ broken"]);
    const result = await profileFromResume(input, deps);

    expect(result).toEqual({ ok: false, errors: "Your reply was not valid JSON", lastOutput: "{ broken", attempts: 3 });
    expect(requests).toHaveLength(3);
    expect(requests[2].messages[1]).toEqual({ role: "assistant", content: "not json" });
    expect(logged).toHaveLength(2);
    expect(logged.join("\n")).not.toContain(RESUME_TEXT);
  });

  it("returns the repaired output and errors of the last attempt when validation keeps failing", async () => {
    const bad = JSON.stringify({ ...validProfile(), email: "not an email" });
    const { deps } = setup([bad, bad]);
    const result = await profileFromResume(input, { ...deps, maxAttempts: 2 });

    if (result.ok) throw new Error("Expected the import to fail");
    expect(result).toMatchObject({ attempts: 2, lastOutput: { email: "not an email" } });
    expect(result.errors).toContain("email");
  });

  it("repairs predictable mistakes on the first attempt and reports them as notes", async () => {
    const reply = JSON.stringify({ ...validProfile(), links: { github: "github.com/ana-reyes-test" } });
    const { deps, requests } = setup([reply]);
    const result = await profileFromResume(input, deps);

    expect(result).toEqual({
      ok: true,
      profile: { ...validProfile(), resumeFile: "resume.pdf" },
      notes: ["links.github had no https://; changed it to https://github.com/ana-reyes-test"],
      attempts: 1,
    });
    expect(requests).toHaveLength(1);
  });

  it("does not retry when the extractor itself fails", async () => {
    const { deps, requests } = setup([]);
    await expect(profileFromResume(input, deps)).rejects.toThrow("ran out of replies");
    expect(requests).toHaveLength(1);
  });
});
