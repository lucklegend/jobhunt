import type { FetchLike } from "../ollama/client.js";
import { USER_AGENT } from "../sources/util.js";
import type { FetchJson } from "./types.js";

/** A GET that reports the HTTP status instead of throwing on it. `body` is undefined when the reply is not JSON. */
export function createFetchJson(fetchImpl: FetchLike = fetch): FetchJson {
  return async function fetchJson(url: string) {
    const res = await fetchImpl(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" } });
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    return { status: res.status, body };
  };
}
