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
cp examples/*.example.json data/   # then rename to profile.json, answers.json, rules.json
cp /path/to/your/resume.pdf data/resume.pdf
npm run check-profile
cp .env.example .env               # pick a scorer (default: free local Ollama)
ollama pull qwen3:8b               # once, if using Ollama
```

Your personal files live in `data/`, which is git-ignored, so your phone number, email and salary never reach this public repository. Set `JOBHUNT_DATA` to use another folder.

### The three files

- **profile.json**: your resume as structured data. Used to fill forms and to judge fit.
- **answers.json**: answers to questions forms keep asking (notice period, salary, work authorization...). Each answer has regex `patterns` matched against the question text, and optional `options` to pick from dropdowns. If no answer matches, the bot will not guess.
- **rules.json**: target titles, title words to skip, where you'll work (remote / on-site areas), minimum monthly salary with exchange rates for converting foreign salaries, the minimum match level (`qualified` or `partial`), and the daily cap.

Update `salary.exchangeRates` now and then; they're used only to compare posted salaries with your minimum.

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
