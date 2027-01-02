import { createServer, type IncomingMessage } from "node:http";

export interface FixtureResponse {
  status?: number;
  /** Content type; HTML when left out. */
  type?: string;
  headers?: Record<string, string>;
  body: string;
}
export type FixtureRoute = FixtureResponse | ((req: IncomingMessage, body: string) => FixtureResponse);

export interface FixtureServer {
  origin: string;
  /** Every request received, in order, including those answered with a 404. */
  requests: { method: string; url: string; body: string }[];
  close(): Promise<void>;
}

/** Serves fixed pages on a free local port. Routes are keyed by path; the query string is not part of the match. */
export function startFixtureServer(routes: Record<string, FixtureRoute>): Promise<FixtureServer> {
  const requests: FixtureServer["requests"] = [];
  const byPath = new Map(Object.entries(routes));

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = req.url ?? "/";
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: req.method ?? "GET", url, body });
      const route = byPath.get(url.split("?")[0] ?? url) ?? { status: 404, body: "Not found" };
      const reply = typeof route === "function" ? route(req, body) : route;
      res.writeHead(reply.status ?? 200, { "Content-Type": reply.type ?? "text/html; charset=utf-8", ...reply.headers });
      res.end(reply.body);
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        origin: `http://127.0.0.1:${port}`,
        requests,
        close: () =>
          new Promise((done, fail) => {
            server.close((err) => (err ? fail(err) : done()));
            // A browser keeps its connections open, which would hold close() up.
            server.closeAllConnections();
          }),
      });
    });
  });
}
