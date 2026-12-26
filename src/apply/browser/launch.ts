import { chromium, type Browser } from "playwright-core";

const CHANNELS = ["msedge", "chrome", "chromium"] as const;
export type BrowserChannel = (typeof CHANNELS)[number];

/** Which browser to launch: JOBHUNT_BROWSER, or installed Edge on Windows and Playwright's Chromium elsewhere. */
export function browserChannel(env: Record<string, string | undefined>, platform: NodeJS.Platform): BrowserChannel {
  const wanted = env.JOBHUNT_BROWSER?.trim();
  if (!wanted) return platform === "win32" ? "msedge" : "chromium";
  const channel = CHANNELS.find((c) => c === wanted);
  if (!channel) throw new Error(`JOBHUNT_BROWSER is "${wanted}". Use one of: ${CHANNELS.join(", ")}.`);
  return channel;
}

export function launchBrowser(opts: { channel: BrowserChannel; headless: boolean }): Promise<Browser> {
  // Playwright's own Chromium is what it launches when no channel is named.
  const channel = opts.channel === "chromium" ? undefined : opts.channel;
  // Playwright would otherwise close the browser and exit on the first Ctrl-C, even in the middle of a submit.
  return chromium.launch({ channel, headless: opts.headless, handleSIGINT: false });
}
