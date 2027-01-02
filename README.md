# jobhunt

Finds developer jobs that match your profile, tailors each application with Claude (a later step, not built yet), and applies automatically, up to a daily cap.

## Status

| Step | What | Status |
|---|---|---|
| 1 | Profile, answer bank and matching rules | Done |
| 2 | Find and score jobs (job boards + company career sites, Claude scoring) | Done |
| 3 | Auto-apply engine (Playwright; Greenhouse, Lever, Ashby, Workable, remote and PH boards). LinkedIn and Indeed go to a one-click approval queue because their terms ban bots. | First slice: Greenhouse, Lever, Ashby (dry run by default) |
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
npm run discover -- --recheck     # filter and score saved jobs again, e.g. after editing rules.json
```

Jobs are saved in `data/jobhunt.db` (SQLite), so each job is fetched and scored once. The same job on several boards counts once. `--recheck` fetches nothing new. It leaves alone jobs a `--submit` run has attempted and jobs found closed.

**Sources**

- Remote job boards with public APIs: Remotive, RemoteOK, Himalayas, Jobicy, Arbeitnow.
- Company career sites on Greenhouse, Lever and Ashby. List the companies in `data/companies.json` by their board name (the part after `boards.greenhouse.io/`, `jobs.lever.co/` or `jobs.ashbyhq.com/`). A wrong name just shows a warning.
- JobStreet, Kalibrr, OnlineJobs.ph, LinkedIn and Indeed have no public API; they come with a later part of step 3.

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
2. **Location** is remote and open to you, or on-site/hybrid in one of your areas. A remote job that names places ("Remote, United States") must name one from `remoteCountries` or say worldwide, global or anywhere. An empty `remoteCountries` accepts any country.
3. **Salary**, when listed, reaches your monthly minimum after converting currency and period.

## Applying

```bash
npm run apply                            # dry run: fill up to 10 forms, submit nothing
npm run apply -- --limit 3               # dry run of at most 3 jobs
npm run apply -- --job "<key>" --headed  # one job, with the browser window visible
npm run apply -- --submit                # send applications for real
```

`apply` takes the jobs marked `to_apply` that were collected from Greenhouse, Lever and Ashby, best fit first. Forms are filled from `profile.json` and `answers.json`, with your resume attached. It never guesses: a required question with no stored answer stops that job. `--limit` counts the jobs attempted, and `<key>` is the `jobKey` found in a job's record, such as `acme|web developer` (keep the quotes).

**Dry run (the default).** Forms are filled and screenshotted, but nothing is submitted. Any request carrying your email, phone number or full name is blocked, and once the first field is filled the page can no longer post anything, file uploads included. A job that filled cleanly stays `to_apply`, and later dry runs skip it unless you name it with `--job`. A job with a problem is moved to `needs_review`, the same as in a real run.

In a dry run the browser reaches the internet through a small proxy inside `jobhunt`, which is shut off before the page closes so nothing slips out at the end. That proxy connects directly, so dry runs don't work on a network that requires its own proxy.

A dry run is not completely silent. It cannot recognise very short answers (one character, or a number of one or two digits), a short answer in the path of an address, or an internal code a form uses in place of the option you picked, so a site could still receive those. It types your city, province and country into Lever's own location search, because Lever only accepts a place picked from its list, so that text does reach Lever. Search boxes on the other sites that look things up as you type can do the same with the answer typed into them.

**`--submit`** sends applications for real, up to `dailyCap` in `rules.json` per day (in your profile's time zone). Only real submissions count toward the cap; dry runs and jobs that were never submitted don't. Do a dry run of one job on each site and check the screenshot before your first `--submit`.

**What you get.** Files go to `data/applications/<date>/`, named after the attempt, site, company and title:

- `.json`: the record, with the form address, the outcome and reason, and each field with its value and where it came from (your profile, an `answers.json` entry, blank or missing)
- `.png`: a screenshot of the filled form, taken before any submit
- `.confirm.png`: the confirmation page, for a submitted application

These files hold your personal details. A job that stops early may have no screenshot or no files at all; the console line still gives the reason.

**`needs_review`** means the tool stopped and left the job to you: a required question had no stored answer, the site showed a CAPTCHA or a login wall, the form rejected the application, or something unexpected happened. Apply by hand from the job's URL, then add an `answers.json` entry so the same question fills next time. If the reason says a submission may have gone through, check your email before applying again. Closed jobs are marked `skipped`. A job that hits a browser or page error is tried again on a later run, and marked `failed` the second time.

> **Check your patterns.** `answers.json` patterns are regular expressions with no anchors, so they match anywhere in a question: `rate` also matches "corporate". Use specific phrases and `\b` word boundaries (written with two backslashes in JSON, as in `"\\brate\\b"`). If you copied an older example file, change its `"rate"` pattern to `"(hourly|daily|pay|expected) rate"`.

**Pacing.** Jobs run one at a time, with a random wait between forms: 45-120 seconds with `--submit`, 10-30 seconds in a dry run. A CAPTCHA, or 3 errors or unexpected pages in a row, stops that site for the rest of the run. Press Ctrl-C once to stop after the current job, twice to quit at once.

**Browser.** The default is the installed Microsoft Edge on Windows and Chromium elsewhere. Set `JOBHUNT_BROWSER` in `.env` to `msedge`, `chrome` or `chromium`. For `chromium`, download it once with `npx playwright-core install chromium`.

## Development

```bash
npm test
npm run typecheck
```
