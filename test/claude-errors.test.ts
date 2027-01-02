import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isClaudeCredentialError } from "../src/cli/claude-errors.js";

/**
 * With no key, the SDK falls back to a credential chain that reads these variables and a config folder
 * (%APPDATA%\Anthropic, ~/.config/anthropic). Blank them and point the folder at an empty temp dir, so a
 * developer who has signed in with Anthropic tooling still sees the no-credentials path.
 */
const CREDENTIAL_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_IDENTITY_TOKEN",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_SERVICE_ACCOUNT_ID",
  "ANTHROPIC_WORKSPACE_ID",
  "ANTHROPIC_SCOPE",
];

describe("isClaudeCredentialError", () => {
  let configDir = "";

  beforeEach(async () => {
    configDir = await mkdtemp(join(tmpdir(), "jobhunt-anthropic-config-"));
    vi.stubEnv("ANTHROPIC_CONFIG_DIR", configDir);
    for (const name of CREDENTIAL_ENV) vi.stubEnv(name, "");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(configDir, { recursive: true, force: true });
  });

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
