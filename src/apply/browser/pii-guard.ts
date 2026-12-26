import type { Browser, BrowserContext, BrowserContextOptions, Request } from "playwright-core";
import { openEgress, type Egress } from "./egress.js";

export interface PiiGuard {
  /** URLs of the requests and WebSockets that were stopped, in order. */
  blocked(): string[];
  /** From here on also stops every request that can carry form data. Call before anything is typed into the page. */
  stopSending(): void;
  /** Also stops requests that carry `value`, when it is long enough not to turn up in an address by chance. */
  protect(value: string): void;
  /** Cuts the network, then closes the context. Closing it directly lets requests out that running scripts send at that moment. */
  close(): Promise<void>;
}

const MIN_PROTECTED_LENGTH = 8;

/**
 * Opens a context that keeps personal data on this machine during a dry run: aborts every request from its pages,
 * frames and popups that carries one of `tokens`, uploads a file, or has a body that cannot be read.
 */
export async function openGuardedContext(
  browser: Pick<Browser, "newContext">,
  tokens: string[],
  options: Omit<BrowserContextOptions, "proxy" | "serviceWorkers"> = {},
): Promise<{ context: BrowserContext; guard: PiiGuard }> {
  const egress = await openEgress();
  let context: BrowserContext | undefined;
  try {
    // A service worker's requests would not pass through context.route.
    context = await browser.newContext({ ...options, serviceWorkers: "block", proxy: { server: egress.server } });
    return { context, guard: await installGuard(context, tokens, egress) };
  } catch (err) {
    await egress.cut();
    await context?.close();
    throw err;
  }
}

/** Must run before the context's first page opens. */
async function installGuard(context: BrowserContext, tokens: string[], egress: Egress): Promise<PiiGuard> {
  const blocked: string[] = [];
  let carriesToken = tokenMatcher(tokens);
  const known = new Set(tokens);
  let sendingStopped = false;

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
  // The pages a site asks the browser to load ahead also skip context.route. The rules are taken out before they are read.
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
    // Some forms save each field as it is filled in, and a lone answer such as a salary matches no token.
    const allowed = !sendingStopped || ["GET", "HEAD", "OPTIONS"].includes(request.method());
    const safe = allowed && isSafe(request, carriesToken);
    if (!safe) blocked.push(request.url());
    // Either call fails when the page has closed in the meantime, and then nothing is sent.
    await (safe ? route.continue() : route.abort()).catch(() => undefined);
  });
  return {
    blocked: () => [...blocked],
    stopSending: () => {
      sendingStopped = true;
    },
    protect: (value) => {
      if (known.has(value) || squash(value).length < MIN_PROTECTED_LENGTH) return;
      known.add(value);
      carriesToken = tokenMatcher([...known]);
    },
    close: async () => {
      // While a context closes its scripts can still run, and what they send then skips context.route.
      await egress.cut();
      await context.close();
    },
  };
}

function isSafe(request: Request, carriesToken: (text: string) => boolean): boolean {
  const headers = request.headers();
  if (/multipart\//i.test(headers["content-type"] ?? "")) return false;
  if ([request.url(), ...Object.values(headers)].some(carriesToken)) return false;

  const body = request.postDataBuffer();
  // Playwright reports a streamed body the same way as no body at all.
  if (!body) return ["GET", "HEAD", "OPTIONS"].includes(request.method());
  const text = readableText(body);
  return text !== undefined && !carriesToken(text);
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

/** Tells whether a text contains any of the tokens, however the page encoded or formatted them. */
function tokenMatcher(tokens: string[]): (text: string) => boolean {
  const checks = tokens.filter((token) => squash(token) !== "").map(tokenCheck);
  return (text) => decodings(text).some((decoded) => checks.some((check) => check(decoded)));
}

function tokenCheck(token: string): (decoded: string) => boolean {
  const digits = token.replace(/\D/g, "");
  if (digits.length >= 7 && !/\p{L}/u.test(token)) {
    // Forms often send the country code apart from the number, or replace it with a 0.
    const subscriber = digits.slice(-9);
    return (decoded) => decoded.replace(/\D/g, "").includes(subscriber);
  }
  const whole = squash(token);
  const words = wordsOf(token);
  const isPhrase = /\s/.test(token.trim()) && words.size > 1;
  return (decoded) => {
    if (squash(decoded).includes(whole)) return true;
    // A name sent as separate first and last name fields.
    const present = wordsOf(decoded);
    return isPhrase && [...words].every((word) => present.has(word));
  };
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
