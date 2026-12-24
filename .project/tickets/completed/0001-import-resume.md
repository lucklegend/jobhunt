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

## Delivered (2026-12-24)

`npm run import-resume` reads `<JOBHUNT_DATA>/resume.pdf`, has the scorer's model (Ollama by default, Claude with `JOBHUNT_SCORER=claude`) turn it into a profile, repairs common model slips, validates against `ProfileSchema`, and writes `profile.json` (or `--out`).

Behaviour:
- A filled-in `profile.json` (anything but missing, blank, or an untouched copy of the example, including broken JSON) is refused without `--force`, before any model call.
- `--force` keeps the old file as `profile.json.<yyyymmdd-hhmmss>.bak` (UTC), never overwriting an earlier backup.
- The target is classified again after the model call, so a profile filled in during the run is backed up before it is replaced.
- Up to 3 attempts; only a profile that passes the schema is written. On failure the last reply goes to `<JOBHUNT_DATA>/profile.import-failed.json` whatever `--out` is, since it holds personal data.
- The CLI says before sending when the resume leaves this machine: always for Claude, and for Ollama when `OLLAMA_HOST` is not this machine (`isLocalHost`: localhost, 127/8, ::1, 0.0.0.0, ::, IPv4-mapped 127.x).
- Repair blanks placeholder values ("N/A", "none", "-", ...) with a note for required fields; in name fields a lone word of letters ("Na", "None") is kept as a possible real name.
- A missing or rejected Claude key prints one clear message in both `import-resume` and `discover` (`src/cli/claude-errors.ts`).

Files: src/cli/import-resume.ts, src/cli/claude-errors.ts, src/cli/discover.ts, src/resume/{extractors,import,is-record,output,pdf-text,prompt,repair,types}.ts, src/ollama/client.ts, README.md, .env.example, vitest.config.ts; tests in test/resume-*.test.ts, test/claude-errors.test.ts, test/ollama-client.test.ts, test/import-resume-cli.test.ts (spawns the real CLI against a stub Ollama).

Decisions the diff does not explain:
- vitest.config.ts fails fast when the cwd has a lower-case drive letter, because vitest 5.1.2 on Windows then loads itself twice and every test fails obscurely.
- Treating 0.0.0.0 as local: Ollama's docs tell users to set `OLLAMA_HOST=0.0.0.0` to listen on all interfaces, and a client connecting there reaches this machine.
- Not taken (user's choice): N-7 (the notice prints the full OLLAMA_HOST, path included) and the middle name "N.A." being dropped as a placeholder.
- Left for later tickets: CR-11 (Ollama non-JSON reply gives a raw JSON.parse error) and the pre-existing Windows libuv assertion (exit 127) after `process.exit(1)` on the failed-import path; a likely fix is `process.exitCode = 1; return`.

Gate: merge gate PASS 2026-12-24 (test.md), 127/127, tsc clean. Code review 3 rounds, security review 2 rounds, all cleared. PR #1.
