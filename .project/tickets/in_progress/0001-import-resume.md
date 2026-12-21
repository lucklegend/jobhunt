# 0001 Import resume into profile.json

## Ask

Add `npm run import-resume` so the profile comes from the resume instead of being typed in by hand.

- Read the resume PDF from the data folder (`JOBHUNT_DATA`, default `data/`; file `resume.pdf`).
- Extract its text and have an AI model turn it into a profile that matches `ProfileSchema` in `src/profile/schema.ts`.
- Model choice follows the scorer setting: free local Ollama by default (`JOBHUNT_OLLAMA_MODEL`, structured JSON output as in `src/score/ollama.ts`), or Claude when `JOBHUNT_SCORER=claude` (`ANTHROPIC_API_KEY`).
- Validate the result against the schema and write `data/profile.json`.
- Never overwrite an existing, filled-in `profile.json` unless `--force` is given.

## Context

- TypeScript run with tsx; tests in vitest; zod 4.
- Needs a PDF text-extraction library.
- The npm registry is slow from this machine; pass a long `--fetch-timeout`. The committed `package-lock.json` lists rolldown's native bindings for every platform, but `npm install` on Windows skipped the win32 one and pruned them from the lockfile (npm optional-dependency bug). `@rolldown/binding-win32-x64-msvc` is now installed in `node_modules`. Do not commit a lockfile that has lost the `@rolldown/binding-*` entries.
- A hand-filled `data/profile.json` already exists (built from the user's resume on 2026-12-21). It is a good reference output for checking the import.

- Decision (2026-12-21): use the local Ollama model `llama3.1` (already pulled); `.env` now sets `JOBHUNT_OLLAMA_MODEL=llama3.1`. llama3.1 is not a thinking model like qwen3; check that the `think: false` option the scorer sends is accepted by it.
