import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";

/** "Preload pages" off. Pages loaded ahead of a click skip context.route, so a dry run could not check them. */
const PREFERENCES = { net: { network_prediction_options: 2 } };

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

export interface LaunchedBrowser {
  browser: Browser;
  /** Closes the browser, then deletes its temporary profile. */
  close(): Promise<void>;
}

export async function launchBrowser(opts: { channel: BrowserChannel; headless: boolean }): Promise<LaunchedBrowser> {
  // Playwright's own Chromium is what it launches when no channel is named.
  const channel = opts.channel === "chromium" ? undefined : opts.channel;
  // Preferences are only read from a profile, and Playwright only takes a profile for a persistent context.
  const profile = await mkdtemp(join(tmpdir(), "jobhunt-browser-"));
  const removeProfile = () => rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
  try {
    await mkdir(join(profile, "Default"));
    await writeFile(join(profile, "Default", "Preferences"), JSON.stringify(PREFERENCES));
    // Playwright would otherwise close the browser and exit on the first Ctrl-C, even in the middle of a submit.
    const context = await chromium.launchPersistentContext(profile, { channel, headless: opts.headless, handleSIGINT: false });
    const browser = context.browser();
    if (!browser) {
      await context.close();
      throw new Error("the browser started without a handle to it");
    }
    return {
      browser,
      close: async () => {
        await browser.close();
        await removeProfile();
      },
    };
  } catch (err) {
    await removeProfile();
    throw err;
  }
}
