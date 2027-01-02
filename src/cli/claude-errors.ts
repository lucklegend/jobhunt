import Anthropic from "@anthropic-ai/sdk";

export const CLAUDE_KEY_MESSAGE = "Claude API key missing or invalid. Set ANTHROPIC_API_KEY in .env.";

/**
 * True when the Claude SDK rejected the credentials: AuthenticationError for a key the API refused,
 * CredentialsError (thrown before any request) when no key is set at all.
 */
export function isClaudeCredentialError(err: unknown): boolean {
  return err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.CredentialsError;
}
