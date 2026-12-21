import { extractText, getDocumentProxy } from "unpdf";

// Fewer visible characters than this means the PDF is almost certainly a scan.
const MIN_TEXT_CHARS = 50;

/** Pass a plain Uint8Array: pdf.js rejects a Node Buffer. */
export async function extractPdfText(bytes: Uint8Array): Promise<{ text: string; pages: number }> {
  const pdf = await getDocumentProxy(bytes);
  const { text: raw, totalPages } = await extractText(pdf, { mergePages: true });

  const text = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (text.replace(/\s/g, "").length < MIN_TEXT_CHARS) {
    throw new Error("The PDF has no selectable text (is it a scanned image?). Export the resume as a text PDF.");
  }
  return { text, pages: totalPages };
}
