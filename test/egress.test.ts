import { connect, createServer } from "node:net";
import type { Browser } from "playwright-core";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { openEgress } from "../src/apply/browser/egress.js";
import { browserChannel, launchBrowser } from "../src/apply/browser/launch.js";
import { startFixtureServer, type FixtureServer } from "./helpers/fixture-server.js";

let browser: Browser;
let closeBrowser: (() => Promise<void>) | undefined;
let server: FixtureServer;

beforeAll(async () => {
  server = await startFixtureServer({ "/": { body: "<p>x</p>" }, "/collect": (_, body) => ({ status: 201, body }) });
  ({ browser, close: closeBrowser } = await launchBrowser({ channel: browserChannel(process.env, process.platform), headless: true }));
}, 60_000);
afterAll(async () => {
  await closeBrowser?.();
  await server?.close();
});
beforeEach(() => {
  server.requests.length = 0;
});

/** A page with no other protection that sends a beacon when it closes, which context.route never sees. */
async function pageThatSendsOnClose() {
  const egress = await openEgress();
  const context = await browser.newContext({ proxy: { server: egress.server } });
  const page = await context.newPage();
  await page.goto(server.origin);
  await page.evaluate(() => addEventListener("pagehide", () => navigator.sendBeacon("/collect", "leaving")));
  server.requests.length = 0;
  return { egress, context, page };
}

it("passes requests and replies on", async () => {
  const { egress, context, page } = await pageThatSendsOnClose();
  const reply = await page.evaluate(async () => {
    const response = await fetch("/collect?a=1", { method: "POST", body: "hello" });
    return [response.status, await response.text()];
  });
  expect(reply).toEqual([201, "hello"]);
  expect(server.requests).toEqual([{ method: "POST", url: "/collect?a=1", body: "hello" }]);
  await context.close();
  await egress.cut();
});

it("lets out what a page sends while closing, unless it was cut", async () => {
  const uncut = await pageThatSendsOnClose();
  await uncut.context.close();
  await expect.poll(() => server.requests.map((r) => r.body), { timeout: 5000 }).toEqual(["leaving"]);
  await uncut.egress.cut();

  const cut = await pageThatSendsOnClose();
  await cut.egress.cut();
  expect(await cut.page.evaluate(() => fetch("/collect").then(() => "sent", () => "failed"))).toBe("failed");
  await cut.context.close();
  await new Promise((done) => setTimeout(done, 1000));
  expect(server.requests).toEqual([]);
});

/** Sends raw text to the proxy and collects what comes back. */
function rawClient(proxy: string, text: string) {
  const { hostname, port } = new URL(proxy);
  let received = "";
  let closed = false;
  const socket = connect(Number(port), hostname, () => socket.write(text));
  socket.on("error", () => undefined).on("data", (data) => (received += String(data))).on("close", () => (closed = true));
  return { send: (more: string) => socket.write(more), received: () => received, closed: () => closed };
}

it("tunnels, and drops an open tunnel when cut", async () => {
  const egress = await openEgress();
  const { host } = new URL(server.origin);
  const client = rawClient(egress.server, `CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
  await expect.poll(client.received).toContain("200 Connection Established");
  client.send(`GET /collect HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
  await expect.poll(client.received).toContain("201 Created");

  expect(client.closed()).toBe(false);
  await egress.cut();
  await expect.poll(client.closed).toBe(true);
});

it.each([
  ["a path instead of an address", "GET / HTTP/1.1\r\nHost: x\r\n\r\n"],
  ["another protocol", "GET ftp://x/ HTTP/1.1\r\nHost: x\r\n\r\n"],
  ["an address Node cannot read", "GET http://%ff@x/ HTTP/1.1\r\nHost: x\r\n\r\n"],
  ["a tunnel to nowhere", "CONNECT :::: HTTP/1.1\r\nHost: x\r\n\r\n"],
  ["a tunnel to a closed port", "CONNECT 127.0.0.1:1 HTTP/1.1\r\nHost: x\r\n\r\n"],
])("hangs up on %s and keeps working", async (_, text) => {
  const egress = await openEgress();
  const client = rawClient(egress.server, text);
  await expect.poll(client.closed, { timeout: 5000 }).toBe(true);
  expect(client.received()).not.toContain("200");
  const next = rawClient(egress.server, `GET ${server.origin}/ HTTP/1.1\r\nHost: x\r\n\r\n`);
  await expect.poll(next.received).toContain("<p>x</p>");
  await egress.cut();
});

it("survives a request that announces a trailer", async () => {
  const egress = await openEgress();
  const client = rawClient(egress.server, `GET ${server.origin}/ HTTP/1.1\r\nHost: x\r\nTrailer: x\r\n\r\n`);
  await expect.poll(client.received).toContain("<p>x</p>");
  await egress.cut();
});

it.each([
  ["a trailer next to a length", "HTTP/1.1 200 OK\r\nTrailer: x\r\nContent-Length: 2\r\n\r\nok"],
  ["an impossible status", "HTTP/1.1 099 Odd\r\nContent-Length: 2\r\n\r\nok"],
])("survives a reply with %s", async (_, reply) => {
  const odd = createServer((socket) => socket.on("error", () => undefined).once("data", () => socket.end(reply)));
  await new Promise<void>((done) => odd.listen(0, "127.0.0.1", done));
  const address = odd.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const egress = await openEgress();
  const client = rawClient(egress.server, `GET http://127.0.0.1:${address.port}/ HTTP/1.1\r\nHost: x\r\n\r\n`);
  await expect.poll(client.closed, { timeout: 5000 }).toBe(true);
  const next = rawClient(egress.server, `GET ${server.origin}/ HTTP/1.1\r\nHost: x\r\n\r\n`);
  await expect.poll(next.received).toContain("<p>x</p>");
  await egress.cut();
  odd.close();
});
