# 0002 Auto-apply engine

## Ask

Step 3 of the README roadmap: apply to the jobs `discover` marked `to_apply`, automatically, up to the daily cap.

- Browser automation with Playwright.
- Fill application forms from `profile.json` and `answers.json`; attach `resume.pdf`.
- Targets named in the README: Greenhouse, Lever, Ashby, Workable, the remote job boards, and the PH boards (JobStreet, Kalibrr, OnlineJobs.ph).
- LinkedIn and Indeed never get a bot submission: their terms ban bots, so their jobs go to a one-click approval queue instead.
- Respect `rules.dailyCap` (example: 100).
- The README promises each application is tailored with Claude.

## Context

- Jobs live in SQLite at `data/jobhunt.db` (`src/store/db.ts`, `JobStore`). Statuses already defined: `new`, `skipped`, `to_apply`, `needs_review`, `applied`, `failed`.
- Sources already collected: Remotive, RemoteOK, Himalayas, Jobicy, Arbeitnow (`src/sources/boards.ts`), Greenhouse/Lever/Ashby company boards (`src/sources/ats.ts`). JobStreet, Kalibrr, OnlineJobs.ph, LinkedIn, Indeed have no public API; the README says they come with this step's browser automation.
- `src/answers/lookup.ts` matches a form question against `answers.json` regex patterns, with optional `options` for dropdowns. If no answer matches, the bot must not guess.
- Scorer choice (`JOBHUNT_SCORER`: ollama / keyword / claude) is the existing pattern for picking a model; the resume import followed it.
- Personal data stays in git-ignored `data/` (`JOBHUNT_DATA`). Tests never touch the real `data/`.
- Windows dev machine: run vitest from Git Bash with an upper-case `C:/` path; PowerShell resolves Node 14.
- The npm registry is slow from this machine (pass a long `--fetch-timeout`), and `package-lock.json` must keep its `@rolldown/binding-*` entries. Playwright also needs a browser download.

## Open questions (to settle before planning)

- First slice: which targets? All of the above is several tickets of work.
- Submit for real from the start, or fill the form and stop for approval / dry-run first?
- Tailoring: cover letter or answers to free-text questions, with which model, and is it in the first slice?
- What happens on a CAPTCHA, a login wall, or a required question with no answer: `needs_review`?
- Rate limits and pacing per site beyond the daily cap.

## Decisions (2026-12-24)

- First slice: Greenhouse, Lever and Ashby only. Workable, the remote boards, the PH boards and the LinkedIn/Indeed approval queue are later tickets.
- Dry-run by default: fill each form, save a screenshot, do not click submit. A `--submit` flag turns on real submission.
- No AI tailoring in this slice. Fill from `profile.json` and `answers.json` only; a required question with no answer sends the job to `needs_review`. Tailoring is a later ticket.

## Decisions at the plan gate (2026-12-24)

- Go-ahead given for plan.md as written.
- Q1: dry runs do not count toward `dailyCap`; only real submissions do.
- Q3: adapter implementers may load one live public application page per ATS, read-only (no typing, clicking or submitting), to model the fixtures.
- Q2, Q5, Q6 taken as the plan recommends: per-company cap is a later ticket; `--submit` does not require a prior dry run; two `error` attempts mark a job `failed`.
- Q4: the user's own `data/answers.json` has the unanchored `"rate"` salary pattern; the user fixes it themselves (the plan does not touch `data/`).
