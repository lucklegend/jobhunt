/**
 * Instructions for turning resume text into profile JSON. There is deliberately no sample
 * profile in here: small models copy sample values into their answer.
 */
export function systemPrompt(today: Date): string {
  return `You turn a resume into a JSON profile of the candidate. Reply with the JSON only.

Today is ${isoDate(today)}. Use it for a job the resume marks as current ("Present") and to count years of experience.

Rules:
- Copy facts only from the resume. Never invent a name, contact detail, employer, date, school, link or skill.
- Leave out optional fields the resume does not have (name.middle, location.province, location.postalCode and each of links). Use [] for an empty list. Never write placeholder text such as "N/A", "unknown" or "(not specified)".
- Job start and end dates are "YYYY-MM". The current job has end: null.
- Education start and end are years written as numbers, e.g. 2018.
- Links are full URLs starting with https://.
- location.timezone is the IANA time zone of the candidate's location, e.g. Asia/Manila.
- yearsOfExperience is the whole number of years of professional work, from the start of the earliest job to today.
- skills.languages holds programming languages; skills.frameworks holds frameworks and libraries; skills.infra holds cloud, devops and tooling; skills.cms holds content management systems; skills.databases holds databases.
- headline is the resume's own title line, or else the most recent job title.
- summary is the resume's summary paragraph, or else 2 to 3 sentences built only from facts in the resume.`;
}

export function resumeMessage(text: string): string {
  return `Turn this resume into the profile JSON.

<resume>
${text}
</resume>`;
}

/** Sent after a reply that failed validation, with the validation errors. */
export function feedbackMessage(errors: string): string {
  return `Your reply did not match the profile format:
${errors}

Reply again with the whole corrected profile JSON. Keep copying facts only from the resume.`;
}

/** YYYY-MM-DD in local time, so the date matches the user's calendar. */
function isoDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}
