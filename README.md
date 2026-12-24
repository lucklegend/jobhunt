# jobhunt

Finds developer jobs that match your profile, tailors each application with Claude, and applies automatically, up to a daily cap.

## Status

| Step | What | Status |
|---|---|---|
| 1 | Profile, answer bank and matching rules | Done |
| 2 | Find and score jobs (job boards + company career sites, Claude scoring) | Done |
| 3 | Auto-apply engine (Playwright; Greenhouse, Lever, Ashby, Workable, remote and PH boards). LinkedIn and Indeed go to a one-click approval queue because their terms ban bots. | Next |
| 4 | Tracking dashboard | Planned |

## Setup

Requires Node 20+.

```bash
npm install
mkdir data
cp examples/answers.example.json data/answers.json
cp examples/rules.example.json data/rules.json
cp /path/to/your/resume.pdf data/resume.pdf
cp .env.example .env               # pick a scorer (default: free local Ollama)
ollama pull qwen3:8b               # once, if using Ollama
npm run import-resume              # builds data/profile.json from the resume
npm run check-profile
```

Prefer to type it yourself? Copy `examples/profile.example.json` to `data/profile.json` and fill it in instead of running `import-resume`.

Your personal files live in `data/`, which is git-ignored, so your phone number, email and salary never reach this public repository. Set `JOBHUNT_DATA` to use another folder.

### The three files

- **profile.json**: your resume as structured data. Used to fill forms and to judge fit.
- **answers.json**: answers to questions forms keep asking (notice period, salary, work authorization...). Each answer has regex `patterns` matched against the question text, and optional `options` to pick from dropdowns. If no answer matches, the bot will not guess.
- **rules.json**: target titles, title words to skip, where you'll work (remote / on-site areas), minimum monthly salary with exchange rates for converting foreign salaries, the minimum match level (`qualified` or `partial`), and the daily cap.

Update `salary.exchangeRates` now and then; they're used only to compare posted salaries with your minimum.

## Importing your resume

```bash
npm run import-resume                         # data/resume.pdf -> data/profile.json
npm run import-resume -- --out data/profile.imported.json   # write somewhere else to compare
npm run import-resume -- --force              # replace a profile you already filled in
```

The AI model is the one set by `JOBHUNT_SCORER` and `JOBHUNT_OLLAMA_MODEL`. With `ollama` the resume stays on your machine, unless `OLLAMA_HOST` points at another computer (the command then says where it is sending the text). With `claude` the resume text is sent to Anthropic and uses tokens. `keyword` has no AI, so the import uses Ollama.

An existing `profile.json` is never overwritten without `--force`, and `--force` keeps the old file as `profile.json.<yyyymmdd-hhmmss>.bak` (for example `profile.json.20261222-093015.bak`). The command tries up to 3 times and only writes a profile that passes the format check. If it fails, look at `data/profile.import-failed.json` and fix it by hand.

Always read the result before you rely on it. Small models can miss or invent details.

## Finding and scoring jobs

```bash
npm run discover                  # collect, filter, and score up to 150 new jobs
npm run discover -- --no-score    # collect and filter only (free)
npm run discover -- --limit 30    # score at most 30 jobs
```

Jobs are saved in `data/jobhunt.db` (SQLite), so each job is fetched and scored once. The same job on several boards counts once.

**Sources**

- Remote job boards with public APIs: Remotive, RemoteOK, Himalayas, Jobicy, Arbeitnow.
- Company career sites on Greenhouse, Lever and Ashby. List the companies in `data/companies.json` by their board name (the part after `boards.greenhouse.io/`, `jobs.lever.co/` or `jobs.ashbyhq.com/`). A wrong name just shows a warning.
- JobStreet, Kalibrr, OnlineJobs.ph, LinkedIn and Indeed have no public API; they come with the browser automation in step 3.

**Scoring**

Each job that passes the filter below is rated `qualified`, `partial` or `not_fit`, with a 0-100 fit, matched and missing skills, and any deal-breakers. Jobs at or above `minimumMatch` get status `to_apply`. Pick the scorer with `JOBHUNT_SCORER` in `.env`:

| Scorer | Cost | Notes |
|---|---|---|
| `ollama` (default) | Free | A local AI model via [Ollama](https://ollama.com). Install Ollama, then `ollama pull qwen3:8b` once. On a slower PC use `qwen3:4b` (set `JOBHUNT_OLLAMA_MODEL`). If Ollama isn't running, the run falls back to `keyword`. |
| `keyword` | Free | No AI: compares the tech words in the posting with your skills. Fast but crude. |
| `claude` | Paid API | Most accurate. Needs `ANTHROPIC_API_KEY`; model set by `JOBHUNT_SCORE_MODEL`. Prints tokens and cost after each run. |

## How a job gets filtered

`src/match/prefilter.ts` runs cheap checks before any Claude call:

1. **Title** matches one of `targetTitles` (spelling variants like Front-End / Frontend / Front End count as the same) and has none of `excludeTitleWords`.
2. **Location** is remote (and not restricted to another country), or on-site/hybrid in one of your areas.
3. **Salary**, when listed, reaches your monthly minimum after converting currency and period.

## Development

```bash
npm test
npm run typecheck
```
