import { createHash } from "node:crypto";

/** From this length on a value is looked for anywhere in a request; a shorter one turns up in addresses by chance. */
const MIN_TOKEN_LENGTH = 8;

export interface AnswerMatcher {
  /** For any part of a request. */
  anywhere(text: string): boolean;
  /** For an answer that is only recognisable as a whole value, in the address, a cookie or a header of the page's own. */
  asValue(url: string, headers: Record<string, string>): boolean;
}

/** Looks for `value`, one answer typed into the form. Undefined when it is too short to tell. */
export function answerMatcher(value: string): AnswerMatcher | undefined {
  const wanted = squash(value);
  if (wanted.length >= MIN_TOKEN_LENGTH) return { anywhere: tokenMatcher([value]), asValue: () => false };
  // "5" or "10" is as likely a page number or a limit.
  if (wanted.length < 2 || /^\d{1,2}$/.test(wanted)) return undefined;

  const hashes = [value, wanted].flatMap(hashesOf);
  const matches = (text: string) => squash(text) === wanted;
  // Consent cookies hold these on every request.
  const isCommon = ["yes", "no", "true", "false"].includes(wanted);
  return {
    anywhere: (text) => decodings(text).some((decoded) => hashes.some((hash) => decoded.toLowerCase().includes(hash))),
    asValue: (url, headers) => {
      if (queryValues(url).some(matches)) return true;
      return Object.entries(headers).some(([name, text]) => {
        if (/^referer$/i.test(name)) return queryValues(text).some(matches);
        return !isCommon && !BROWSER_HEADERS.test(name) && valuesIn(text).some(matches);
      });
    },
  };
}

/** Set by the browser. They hold short words such as "en" and "US" on every request. */
const BROWSER_HEADERS = /^(accept(-.*)?|user-agent|sec-.*|origin|host|connection|content-(type|length)|cache-control|pragma|upgrade-insecure-requests|priority|range|if-.*)$/i;

function queryValues(url: string): string[] {
  if (!URL.canParse(url)) return [];
  const { search, searchParams } = new URL(url);
  return [search, ...searchParams.values()].flatMap(valuesIn);
}

/** The text and every value inside it, also within JSON or another encoding. */
function valuesIn(text: string): string[] {
  const all = decodings(text);
  return [...all, ...all.flatMap((decoded) => decoded.split(/[?&=;,:|"'{}[\]\s]+/))];
}

/** Tells whether a text contains any of the tokens, however the page encoded or formatted them. */
export function tokenMatcher(tokens: string[]): (text: string) => boolean {
  const checks = tokens.filter((token) => squash(token) !== "").map(tokenCheck);
  return (text) => decodings(text).some((decoded) => checks.some((check) => check(decoded)));
}

function tokenCheck(token: string): (decoded: string) => boolean {
  const digits = token.replace(/\D/g, "");
  if (digits.length >= 7 && !/\p{L}/u.test(token)) {
    // Forms often send the country code apart from the number, or replace it with a 0.
    const subscriber = digits.slice(-9);
    const hashes = [token, digits, `+${digits}`].flatMap(hashesOf);
    return (decoded) => decoded.replace(/\D/g, "").includes(subscriber) || hashes.some((hash) => decoded.toLowerCase().includes(hash));
  }
  const whole = squash(token);
  const hashes = hashesOf(token);
  const words = wordsOf(token);
  const isPhrase = /\s/.test(token.trim()) && words.size > 1;
  return (decoded) => {
    const squashed = squash(decoded);
    if (squashed.includes(whole) || hashes.some((hash) => squashed.includes(hash))) return true;
    // A name sent as separate first and last name fields.
    const present = wordsOf(decoded);
    return isPhrase && [...words].every((word) => present.has(word));
  };
}

/** Trackers send an email or phone number as a hash of its trimmed, lower-case form. */
function hashesOf(token: string): string[] {
  const plain = token.trim().toLowerCase();
  return ["md5", "sha1", "sha256"].map((algorithm) => createHash(algorithm).update(plain).digest("hex"));
}

function wordsOf(text: string): Set<string> {
  return new Set(text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu));
}

/** Letters and digits only, so spaces, "+", and punctuation cannot hide a match. */
function squash(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** The text itself, then with URL, JSON and base64 encoding undone, including one inside another. */
function decodings(text: string): string[] {
  const found = new Set([text]);
  let layer = [text];
  for (let depth = 0; depth < 3; depth++) {
    layer = layer.flatMap((t) => [unescape(t), ...fromBase64(t)]).filter((t) => !found.has(t));
    for (const t of layer) found.add(t);
  }
  return [...found];
}

function unescape(text: string): string {
  return text
    .replace(/(?:%[0-9a-f]{2})+/gi, (run) => Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8"))
    .replace(/\\+u([0-9a-f]{4})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\+[nrt]/g, " ");
}

function fromBase64(text: string): string[] {
  // A "/" can be part of the data or the path separator in front of it.
  const runs = [...(text.match(/[\w+/-]{12,}/g) ?? []), ...(text.match(/[\w+-]{12,}/g) ?? [])];
  return runs.map((run) => Buffer.from(run, "base64").toString("utf8"));
}
