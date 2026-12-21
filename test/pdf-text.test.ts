import { describe, expect, it } from "vitest";
import { extractPdfText } from "../src/resume/pdf-text.js";
import { makePdf } from "./helpers/make-pdf.js";

describe("extractPdfText", () => {
  it("returns the lines of a text PDF", async () => {
    const lines = [
      "Jane Sample",
      "Senior Widget Engineer",
      "Acme Widgets (2019 - Present)",
      "Built and maintained widget pipelines for many customers.",
    ];
    const { text, pages } = await extractPdfText(makePdf(lines));
    expect(pages).toBe(1);
    expect(text.split("\n")).toEqual(lines);
  });

  it("throws a plain message when the page has no text", async () => {
    await expect(extractPdfText(makePdf([]))).rejects.toThrow("no selectable text");
  });

  it("treats a page with only a few characters as having no text", async () => {
    await expect(extractPdfText(makePdf(["1"]))).rejects.toThrow("no selectable text");
  });
});
