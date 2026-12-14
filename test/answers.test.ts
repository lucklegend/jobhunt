import { describe, expect, it } from "vitest";
import answersJson from "../examples/answers.example.json" with { type: "json" };
import { lookupAnswer } from "../src/answers/lookup.js";
import { AnswersSchema } from "../src/profile/schema.js";

const answers = AnswersSchema.parse(answersJson);

describe("lookupAnswer", () => {
  it("finds answers by question wording", () => {
    expect(lookupAnswer("Are you legally authorized to work in the Philippines?", answers)?.answer.answer).toBe("Yes");
    expect(lookupAnswer("What is your notice period?", answers)?.answer.answer).toBe("Immediately");
  });

  it("picks a matching form option", () => {
    const m = lookupAnswer("When can you start?", answers, ["1 month", "2 weeks", "Immediately"]);
    expect(m?.option).toBe("Immediately");
  });

  it("returns undefined rather than guessing", () => {
    expect(lookupAnswer("Describe your favourite algorithm", answers)).toBeUndefined();
    expect(lookupAnswer("When can you start?", answers, ["1 month", "3 months"])).toBeUndefined();
  });
});
