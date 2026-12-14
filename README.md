# jobhunt

Finds developer jobs that match your profile, tailors each application with Claude, and applies automatically, up to a daily cap.

## Status

| Step | What | Status |
|---|---|---|
| 1 | Profile, answer bank and matching rules | Done |
| 2 | Find and score jobs (job boards + company career sites, Claude scoring) | Next |
| 3 | Auto-apply engine (Playwright; Greenhouse, Lever, Ashby, Workable, remote and PH boards). LinkedIn and Indeed go to a one-click approval queue because their terms ban bots. | Planned |
| 4 | Tracking dashboard | Planned |

## Setup

Requires Node 20+.

```bash
npm install
mkdir data
cp examples/*.example.json data/   # then rename to profile.json, answers.json, rules.json
cp /path/to/your/resume.pdf data/resume.pdf
npm run check-profile
```

Your personal files live in `data/`, which is git-ignored, so your phone number, email and salary never reach this public repository. Set `JOBHUNT_DATA` to use another folder.

### The three files

- **profile.json**: your resume as structured data. Used to fill forms and to judge fit.
- **answers.json**: answers to questions forms keep asking (notice period, salary, work authorization...). Each answer has regex `patterns` matched against the question text, and optional `options` to pick from dropdowns. If no answer matches, the bot will not guess.
- **rules.json**: target titles, title words to skip, where you'll work (remote / on-site areas), minimum monthly salary with exchange rates for converting foreign salaries, the minimum match level (`qualified` or `partial`), and the daily cap.

Update `salary.exchangeRates` now and then; they're used only to compare posted salaries with your minimum.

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
