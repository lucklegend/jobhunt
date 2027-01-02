# 0003 Web UI

## Ask

Give jobhunt a UI, so jobs and applications are handled on a screen instead of through CLI commands and JSON files. It is a local web app (see Decisions).

This is step 4 of the README roadmap ("Tracking dashboard"). It is also the base for 0004 (video links) and 0005 (resume upload).

Proposed first slice:

- **Job list**, filtered by status (`to_apply`, `needs_review`, `applied`, `failed`, `skipped`), with fit score, company, source and a link to the posting.
- **Job detail**: description, matched and missing skills, deal-breakers, and application attempts with the reason a job went to `needs_review`.
- **Status change by hand**: mark as applied, skip, or send back to `to_apply`.

## Context

- One user, one Windows machine. The data is local: SQLite at `data/jobhunt.db` (`src/store/db.ts`, `JobStore`) and JSON files in the git-ignored `data/`.
- The project is TypeScript on Node 20+, run with tsx. It has no server or frontend yet.
- 0002 (auto-apply engine) is in progress and adds an `applications` table with an outcome for each attempt, plus screenshots under `data/applications/`. The job detail page depends on it. 0002 leaves a review screen, and resetting `failed`/`needs_review` jobs to `to_apply`, to a later ticket; this is that ticket.
- 0002 never submits a job twice. Sending a job back to `to_apply` from the UI must not get around that.
- The CLI and the UI may use the database at the same time, so concurrent access needs a decision (WAL mode, busy timeout).

## Options

| Option | For | Against |
|---|---|---|
| **A. Local web app** (recommended): `npm run ui` starts a small server on this machine, opened in the browser | Reuses the existing TypeScript code and database directly. File upload and embedded video are easy. | Needs a running command. The local server must be protected (see Constraints). |
| B. Desktop app (Electron or Tauri) | Own window and icon; feels like an app. | Packaging and a large dependency for one user. Can wrap option A later. |
| C. Hosted web app | Reachable from a phone. | Needs login and hosting, and puts personal data online. The browser automation and Ollama still run on the PC. |
| D. Terminal UI | Smallest build. | Poor fit for screenshots, video links and file upload. |

Suggested stack for A: a small Node HTTP server (such as Hono) for the API, and React with Vite for the pages.

## Constraints

- The server listens on 127.0.0.1 only. It also rejects requests from other origins and unknown `Host` headers, because any website open in the browser can otherwise send requests to a local port.
- Job descriptions come from outside sources, so they are never rendered as raw HTML.

## Open questions

- React with Vite, or another frontend?
- Should editing `answers.json` and `rules.json` be in the UI? Suggested as a later ticket.

## Order

Build after 0002 lands, because both change `src/store/db.ts`. 0004 and 0005 follow this one.

## Decisions (2026-12-25)

- Option A: a local web app, started with `npm run ui` and opened in the browser.
- The first version only shows jobs and updates them. Starting `discover` and `apply` runs from the UI is a later ticket.
