# 0005 Upload resume in the UI

## Ask

Let the user upload their resume in the new UI, instead of copying `resume.pdf` into the data folder and running a command.

Proposed behaviour:

- Pick or drag in a PDF. It is saved as the resume in the data folder, and the previous file is kept as a backup.
- The UI offers to rebuild the profile from the new resume, using the same import as `npm run import-resume`, and shows progress while it runs.
- The new profile is shown next to the current one, and replaces it only after the user confirms.
- A file that is not a PDF, is too large, or has no readable text gets a clear message, and the current resume and profile stay as they are.

## Context

- Depends on 0003 (web UI).
- The import exists from 0001: `profileFromResume` (`src/resume/import.ts`), `extractPdfText` (`src/resume/pdf-text.ts`), and `classifyExisting` and `saveProfile` (`src/resume/output.ts`). The steps that tie them together are inside `src/cli/import-resume.ts`, which prints to the console and calls `process.exit`. They need to move into a shared function that the CLI and the UI both call.
- The import can take a couple of minutes and tries up to 3 times, so it cannot be a single blocking page request.
- 0001's protections must hold here too: a filled-in profile is never replaced without a backup, and the user is told before resume text leaves the machine (Claude, or an `OLLAMA_HOST` on another computer).
- Applications attach `resume.pdf` (0002), so a new upload changes what employers receive from the next application on. Uploading during an apply run must not leave a half-written file.
- Resumes are personal data: they stay in the git-ignored data folder.

## Open questions

- PDF only, or DOCX too? Suggested: PDF only, since the importer reads only PDF.
- Can profile fields be edited in the UI before confirming? Small models miss or invent details, so this is useful, but it makes the ticket bigger.

## Decisions (2026-12-25)

- One current resume. Several versions picked per job are out of scope.
