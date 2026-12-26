# 0004 Save video links for applications

## Ask

Some applications require a Loom video or another video link. Let the user save that link in the UI.

Proposed behaviour:

- A job's page has a field to add, edit, open and remove its video link. The link is still there after a restart.
- Any `https` video link works (Loom, YouTube, Google Drive and so on), not only Loom.
- Jobs that ask for a video are easy to find in the job list, and show whether a link has been saved.
- The apply engine uses the saved link when a form asks for a video.

## Context

- Depends on 0003 (web UI) for the screen and 0002 (auto-apply engine) for filling the form.
- Only the link is stored. The video stays on Loom or wherever it was recorded.
- `lookupAnswer` (`src/answers/lookup.ts`) matches a form question to one stored answer for all jobs. A general intro video already works today by adding an `answers.json` entry with patterns such as `loom` and `video`. A link for one specific job has nowhere to live yet; that is the gap this ticket fills.
- Under 0002, a required question with no stored answer sends the job to `needs_review`. After the link is saved, the job needs a way back to `to_apply` (0003 covers status changes).
- Some postings ask for a video only in the description ("send us a 2-minute Loom"), with no form field for it.

## Open questions

- How is a job recognised as needing a video: from the form question, from words in the description, or marked by hand? Suggested: form question and description words, with a manual override.
- Can a job have more than one link, or a note beside it (such as what the video should cover)?

## Decisions (2026-12-25)

- Both kinds of video: one general intro video, and a link per job. The job's own link is used first.
- With no job-specific link saved, the engine sends the general intro video only for a plain intro-video question. A question specific to the company or role stops the job at `needs_review`.
