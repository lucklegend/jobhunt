import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";

export interface Egress {
  /** Address to give the browser as its proxy. */
  server: string;
  /** Drops every open connection and refuses new ones. Nothing the browser sends after this leaves the machine. */
  cut(): Promise<void>;
}

/**
 * A local proxy that is the browser's only way out. Cutting it holds for requests that skip context.route as well,
 * such as those a page sends while it closes.
 */
export function openEgress(): Promise<Egress> {
  const sockets = new Set<Duplex>();
  let isCut = false;

  function track(socket: Duplex): void {
    sockets.add(socket);
    // A dropped connection also reports an error, which would otherwise end the process.
    socket.on("error", () => socket.destroy()).on("close", () => sockets.delete(socket));
    if (isCut) socket.destroy();
  }

  // Plain HTTP arrives here with the full address as its URL.
  const proxy = createServer((req, res) => {
    const url = req.url ?? "";
    if (isCut || !/^http:/i.test(url) || !URL.canParse(url)) {
      res.destroy();
      return;
    }
    // Node throws on this one later, where nothing can catch it. Browsers never send it.
    delete req.headers.trailer;
    // Node refuses some addresses and replies that a browser or a server may still send. That ends this request only.
    try {
      const upstream = httpRequest(url, { method: req.method, headers: req.headers, agent: false }, (reply) => {
        reply.on("error", () => res.destroy());
        try {
          res.writeHead(reply.statusCode ?? 502, reply.rawHeaders);
          reply.pipe(res);
        } catch {
          res.destroy();
        }
      });
      upstream.on("socket", track).on("error", () => res.destroy());
      res.on("close", () => upstream.destroy());
      req.pipe(upstream);
    } catch {
      res.destroy();
    }
  });
  proxy.on("connection", track);

  // HTTPS asks for a tunnel, which stays encrypted.
  proxy.on("connect", (req, client, head) => {
    const address = `http://${req.url ?? ""}`;
    if (isCut || !URL.canParse(address)) {
      client.destroy();
      return;
    }
    const target = new URL(address);
    const upstream = connect(Number(target.port || 80), target.hostname.replace(/^\[|\]$/g, ""));
    track(upstream);
    upstream.on("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    upstream.on("close", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });

  return new Promise((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", () => {
      const address = proxy.address();
      if (!address || typeof address === "string") {
        reject(new Error("the local proxy has no port"));
        return;
      }
      resolve({
        server: `http://127.0.0.1:${address.port}`,
        cut: () => {
          isCut = true;
          const closed = new Promise<void>((done) => proxy.close(() => done()));
          for (const socket of sockets) socket.destroy();
          return closed;
        },
      });
    });
  });
}
