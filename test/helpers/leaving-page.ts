import { browserChannel, launchBrowser } from "../../src/apply/browser/launch.js";
import { openGuardedContext } from "../../src/apply/browser/pii-guard.js";

// Run with `node --import tsx`, like `npm run apply`: tsx compiles functions differently from vitest, which once
// stopped the guard's scripts in the page. Opens the form at argv[2], types the text in argv[3] and leaves the page.
const [, , url = "", typed = ""] = process.argv;
const { browser, close } = await launchBrowser({ channel: browserChannel(process.env, process.platform), headless: true });
try {
  const { context, guard } = await openGuardedContext(browser, []);
  const page = await context.newPage();
  await page.goto(url);
  await page.fill("input", typed);
  await page.reload();
  await page.waitForTimeout(500);
  await guard.close();
} finally {
  await close();
}
