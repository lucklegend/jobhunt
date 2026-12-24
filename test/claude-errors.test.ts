import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { isClaudeCredentialError } from "../src/cli/claude-errors.js";

describe("isClaudeCredentialError", () => {
  it("recognises the error the SDK throws when no key is set", async () => {
    const client = new Anthropic({ apiKey: null, authToken: null, baseURL: "http://127.0.0.1:1", maxRetries: 0 });
    const err = await client.messages.create({ model: "m", max_tokens: 1, messages: [{ role: "user", content: "x" }] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Anthropic.CredentialsError);
    expect(isClaudeCredentialError(err)).toBe(true);
  });

  it("recognises a rejected key and ignores other errors", () => {
    expect(isClaudeCredentialError(new Anthropic.AuthenticationError(401, undefined, "bad key", new Headers()))).toBe(true);
    expect(isClaudeCredentialError(new Error("network down"))).toBe(false);
  });
});
