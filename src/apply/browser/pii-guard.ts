import type { Browser, BrowserContext, BrowserContextOptions } from "playwright-core";
import { openEgress, type Egress } from "./egress.js";
import { answerMatcher, tokenMatcher, type AnswerMatcher } from "./pii-match.js";

export interface PiiGuard {
  /** URLs of the requests and WebSockets that were stopped, in order. */
  blocked(): string[];
  /** From here on also stops every request that can carry form data. Call before anything is typed into the page. */
  stopSending(): void;
  /** Also stops requests that carry `value`. A short one counts only as a whole value or a hash, and one or two digits not at all. */
  protect(value: string): void;
  /** Cuts the network, then closes the context. Closing it directly lets requests out that running scripts send at that moment. */
  close(): Promise<void>;
}

/** What the guard judges a request by, from either of the two places that see requests. */
interface Outgoing {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Buffer | undefined;
}

/**
 * Opens a context that keeps personal data on this machine during a dry run: aborts every request from its pages,
 * frames and popups that carries one of `tokens`, uploads a file, or has a body that cannot be read.
 */
export async function openGuardedContext(
  browser: Pick<Browser, "newContext" | "newBrowserCDPSession">,
  tokens: string[],
  options: Omit<BrowserContextOptions, "proxy" | "serviceWorkers"> = {},
): Promise<{ context: BrowserContext; guard: PiiGuard }> {
  const egress = await openEgress();
  let context: BrowserContext | undefined;
  try {
    // A service worker's requests would not pass through context.route.
    context = await browser.newContext({ ...options, serviceWorkers: "block", proxy: { server: egress.server } });
    return { context, guard: await installGuard(browser, context, tokens, egress) };
  } catch (err) {
    await egress.cut();
    await context?.close();
    throw err;
  }
}

/** Must run before the context's first page opens. */
async function installGuard(browser: Pick<Browser, "newBrowserCDPSession">, context: BrowserContext, tokens: string[], egress: Egress): Promise<PiiGuard> {
  const blocked: string[] = [];
  const carriesToken = tokenMatcher(tokens);
  const answers: AnswerMatcher[] = [];
  const known = new Set(tokens);
  let sendingStopped = false;

  function isSafe({ url, method, headers, body }: Outgoing): boolean {
    const isRead = ["GET", "HEAD", "OPTIONS"].includes(method);
    // Some forms save each field as it is filled in, and a lone answer such as a salary matches no token.
    if (sendingStopped && !isRead) return false;
    const contentType = Object.entries(headers).find(([name]) => name.toLowerCase() === "content-type")?.[1] ?? "";
    if (/multipart\//i.test(contentType)) return false;
    // A streamed body is reported the same way as no body at all.
    if (!body && !isRead) return false;
    const text = body ? readableText(body) : "";
    if (text === undefined) return false;
    if ([url, text, ...Object.values(headers)].some((part) => carriesToken(part) || answers.some((answer) => answer.anywhere(part)))) return false;
    return !answers.some((answer) => answer.asValue(url, headers));
  }

  // tsx wraps nested functions in calls to a helper that does not exist in the page, which would stop the scripts
  // below at their first line. A string, so that it is not rewritten itself.
  await context.addInitScript({ content: "globalThis.__name ??= (fn) => fn" });
  // These send data without passing through context.route, or, for a worker, can open a WebSocket that does.
  await context.addInitScript(() => {
    for (const name of ["Worker", "SharedWorker", "WebTransport", "RTCPeerConnection", "webkitRTCPeerConnection", "fetchLater"]) {
      Reflect.deleteProperty(globalThis, name);
    }
  });
  // Whatever a page sends while it closes or navigates away skips context.route, so it is never told that it is leaving.
  await context.addInitScript(() => {
    const leaving = ["beforeunload", "pagehide", "unload", "visibilitychange", "freeze", "pageswap"];
    const listen = EventTarget.prototype.addEventListener;
    const stop = (event: Event) => event.stopImmediatePropagation();
    // Before the page's own scripts, so these are called first. Adding one that is still there changes nothing.
    const guardLeaving = () => {
      for (const type of leaving) listen.call(globalThis, type, stop, { capture: true });
    };
    guardLeaving();
    // document.open(), which write() can call by itself, drops those listeners.
    for (const name of ["open", "write", "writeln"] as const) {
      const original: (...args: string[]) => unknown = Document.prototype[name];
      Object.assign(Document.prototype, {
        [name](this: Document, ...args: string[]) {
          // On a finished page write() starts a new one. Opening it here first puts the listeners back before the text runs.
          if (name !== "open" && this.readyState === "complete") this.open();
          const result = original.apply(this, args);
          guardLeaving();
          return result;
        },
      });
    }
    // What the page adds in between, or while write() runs, must not come first.
    Object.assign(EventTarget.prototype, {
      addEventListener(this: EventTarget | undefined, ...args: Parameters<typeof listen>) {
        if (!leaving.includes(String(args[0]))) listen.apply(this ?? globalThis, args);
      },
    });
    for (const target of [globalThis, Document.prototype, HTMLBodyElement.prototype, HTMLFrameSetElement.prototype]) {
      for (const type of leaving) {
        if (`on${type}` in target) Object.defineProperty(target, `on${type}`, { get: () => null, set: () => undefined });
      }
    }
  });
  // The pages a site asks the browser to load ahead also skip context.route. launchBrowser turns that off; this holds in a browser that ignores the setting.
  await context.addInitScript(() => {
    const observer = new MutationObserver((records) => {
      for (const node of records.flatMap((record) => [...record.addedNodes])) {
        if (!(node instanceof Element)) continue;
        for (const el of [node, ...node.querySelectorAll("script")]) {
          if (el instanceof HTMLScriptElement && /speculationrules/i.test(el.type)) el.remove();
        }
      }
    });
    const watched = { childList: true, subtree: true };
    observer.observe(document, watched);
    const attach = Element.prototype.attachShadow;
    Object.assign(Element.prototype, {
      attachShadow(this: Element, init: ShadowRootInit) {
        const root = attach.call(this, init);
        observer.observe(root, watched);
        return root;
      },
    });
  });
  // Never connected to the server, so the page's messages go nowhere.
  await context.routeWebSocket(/.*/, (socket) => {
    blocked.push(socket.url());
  });
  await context.route("**/*", async (route) => {
    const request = route.request();
    const safe = isSafe({ url: request.url(), method: request.method(), headers: request.headers(), body: request.postDataBuffer() ?? undefined });
    if (!safe) blocked.push(request.url());
    // Either call fails when the page has closed in the meantime, and then nothing is sent.
    await (safe ? route.continue() : route.abort()).catch(() => undefined);
  });
  // Sees requests that skip context.route: from a popup that closes right after sending, or a <link rel="prerender">.
  const network = await browser.newBrowserCDPSession();
  network.on("Fetch.requestPaused", ({ requestId, request }) => {
    const { url, method, headers, postData, postDataEntries = [], hasPostData } = request;
    const parts = postDataEntries.flatMap(({ bytes }) => (bytes === undefined ? [] : [Buffer.from(bytes, "base64")]));
    const isWhole = parts.length > 0 && parts.length === postDataEntries.length;
    const body = isWhole ? Buffer.concat(parts) : postData === undefined ? undefined : Buffer.from(postData);
    const safe = (!hasPostData || body !== undefined) && isSafe({ url, method, headers, body });
    if (!safe && !blocked.includes(request.url)) blocked.push(request.url);
    const answer = safe
      ? network.send("Fetch.continueRequest", { requestId })
      : network.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    // Fails when the page has closed in the meantime, and then nothing is sent.
    answer.catch(() => undefined);
  });
  await network.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await checkInstalled(context);
  return {
    blocked: () => [...blocked],
    stopSending: () => {
      sendingStopped = true;
    },
    protect: (value) => {
      if (known.has(value)) return;
      known.add(value);
      const matcher = answerMatcher(value);
      if (matcher) answers.push(matcher);
    },
    close: async () => {
      // While a context closes its scripts can still run, and what they send then skips context.route.
      await egress.cut();
      await context.close();
      await network.detach().catch(() => undefined);
    },
  };
}

/** A script that fails in the page does so silently, so this looks for its effect. Throws when there is none. */
async function checkInstalled(context: BrowserContext): Promise<void> {
  const page = await context.newPage();
  const isGuarded = await page.evaluate(() => {
    let heard = false;
    addEventListener("pagehide", () => {
      heard = true;
    });
    dispatchEvent(new Event("pagehide"));
    return !heard && !("Worker" in globalThis);
  });
  await page.close();
  if (!isGuarded) throw new Error("the dry-run guard did not start in the page");
}

/** The body as text, or undefined when it is binary or compressed and so cannot be checked. */
function readableText(body: Buffer): string | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
    // "H4sI" is how gzip data starts in base64.
    return text.includes("\0") || /H4sI[\w+/-]{8}/.test(text) ? undefined : text;
  } catch {
    return undefined;
  }
}
