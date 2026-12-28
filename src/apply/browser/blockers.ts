import type { Frame, Page } from "playwright-core";
import { norm } from "../../answers/lookup.js";
import { isLocalHost } from "../../ollama/client.js";
import type { AtsAdapter, Blocker } from "../types.js";

const CLOSED_TEXT = [
  /no longer accepting applications/,
  /\b(job|position|posting|role)( you are looking for)? (is|was) (not found|no longer (available|open|active))/,
  /\bjob not found\b/,
  // "Open until the position has been filled" describes an open job.
  /(?<!\b(until|once|when|after|if) (the|this) )\b(position|job|role) has been filled/,
];

/**
 * What stops the application on the current page, if anything.
 * `status` is the HTTP status the page was loaded with. Nothing here tries to get past a blocker.
 */
export async function detectBlocker(
  page: Page,
  adapter: Pick<AtsAdapter, "hosts" | "submitButton">,
  status = 200,
): Promise<Blocker | undefined> {
  const offSite = offSiteBlocker(page.url(), adapter.hosts);
  if (offSite) return offSite;

  const captcha = await captchaBlocker(page);
  if (captcha) return captcha;

  const missing = missingPageBlocker(status);
  if (missing) return missing;

  const { pathname } = new URL(page.url());
  if (/\/(login|sign[-_]?in)(\/|$)/i.test(pathname)) return { kind: "login", detail: `sent to a login page (${pathname})` };
  if (await page.locator("input[type=password]").filter({ visible: true }).count()) {
    return { kind: "login", detail: "the page asks for a password" };
  }

  if (status >= 400) return { kind: "unexpected", detail: `the page answered with status ${status}` };

  const text = norm(await page.locator("body").innerText());
  const closed = CLOSED_TEXT.map((pattern) => pattern.exec(text)?.[0]).find((match) => match !== undefined);
  if (!closed) return undefined;
  // Skipping the job is final, so a page that still offers the form is left for a person to judge.
  return (await adapter.submitButton(page).filter({ visible: true }).count())
    ? { kind: "unexpected", detail: `the page says "${closed}" but still shows a form` }
    : { kind: "closed", detail: `the page says "${closed}"` };
}

export function missingPageBlocker(status: number | undefined): Blocker | undefined {
  return status === 404 || status === 410 ? { kind: "closed", detail: `the page answered with status ${status}` } : undefined;
}

/** Set when `url` is not on one of the ATS's hosts, or is not encrypted. Plain HTTP is for local test servers only. */
export function offSiteBlocker(url: string, hosts: readonly string[]): Blocker | undefined {
  const { hostname, protocol } = new URL(url);
  const secure = protocol === "https:" || (protocol === "http:" && isLocalHost(url));
  if (secure && hosts.includes(hostname)) return undefined;
  return { kind: "off_site", detail: `the page is on ${hostname || protocol}, not on the application site` };
}

/** A challenge a person has to answer. The invisible kind, and its badge, do not count. */
export async function captchaBlocker(page: Page): Promise<Blocker | undefined> {
  const headings = await page.locator("h1, h2").allInnerTexts();
  if ([await page.title(), ...headings].some((text) => /^just a moment\b/i.test(text.trim()))) {
    return { kind: "captcha", detail: "Cloudflare is checking the browser" };
  }
  // Going through the frames, not the DOM, also finds a widget inside a closed shadow root.
  for (const frame of page.frames()) {
    try {
      const name = await challengeName(frame);
      if (name && (await isFrameVisible(frame))) return { kind: "captcha", detail: `a ${name} challenge is showing` };
    } catch (err) {
      // The page may take a frame away while it is being looked at.
      if (!frame.isDetached()) throw err;
    }
  }
  return undefined;
}

async function challengeName(frame: Frame): Promise<string | undefined> {
  if (!frame.parentFrame()) return undefined;
  const element = await frame.frameElement();
  // A frame that failed to load has an error page's URL, but keeps its src.
  const address = `${await element.getAttribute("src")} ${frame.url()}`;
  if (/recaptcha\/(api2|enterprise)\/bframe/.test(address)) return "reCAPTCHA";
  // The "I'm not a robot" box; the badge is the same frame with size=invisible.
  if (/recaptcha\/(api2|enterprise)\/anchor/.test(address) && !/[?&]size=invisible/.test(address)) return "reCAPTCHA";
  if (/hcaptcha\.com/.test(address) && !/frame=checkbox-invisible/.test(address)) return "hCaptcha";
  if (/challenges\.cloudflare\.com/.test(address)) return "Cloudflare";
  return undefined;
}

/** Whether the frame and every frame around it can be seen. Idle challenges wait off the page or fully transparent. */
async function isFrameVisible(frame: Frame): Promise<boolean> {
  for (let current: Frame | null = frame; current?.parentFrame(); current = current.parentFrame()) {
    const element = await current.frameElement();
    const visible = await element.evaluate((el) => {
      if (!(el instanceof Element) || el.closest(".grecaptcha-badge")) return false;
      const box = el.getBoundingClientRect();
      const onPage = box.right + scrollX > 0 && box.bottom + scrollY > 0;
      return onPage && box.width > 1 && box.height > 1 && el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    });
    if (!visible) return false;
  }
  return true;
}
