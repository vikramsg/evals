import { inspect } from "node:util";
import { expect, test } from "vitest";
import { credentialResolver, Secret, takeCredentialOverrides } from "../../src/harness/credentials.ts";
import type { CredentialSources } from "../../src/harness/credentials.ts";

const now = 1_800_000_000_000;
const signIn = (expiresAt: number) => JSON.stringify({ claudeAiOauth: { accessToken: "claude-token", expiresAt } });

function fakeSources(claude: string | null = signIn(now + 30 * 60_000)) {
  const reads: Array<string> = [];
  const sources: CredentialSources = {
    readClaudeCredentials: async () => {
      reads.push("claude");
      return claude;
    },
    now: () => now,
  };
  return { reads, sources };
}

test("scrubs, trims and prefers the override without reading the host store", async () => {
  const env = { EVALS_CLAUDE_CODE_OAUTH_TOKEN: " env-claude\n", PATH: "/usr/bin" };
  const { sources, reads } = fakeSources();
  const resolve = credentialResolver(takeCredentialOverrides(env), sources);
  expect(env).toEqual({ PATH: "/usr/bin" });
  expect((await resolve("claude-subscription")).reveal()).toBe("env-claude");
  expect(reads).toEqual([]);
});

test("a blank override uses the stored Claude sign-in, read once", async () => {
  const { sources, reads } = fakeSources();
  const resolve = credentialResolver(takeCredentialOverrides({ EVALS_CLAUDE_CODE_OAUTH_TOKEN: " \n" }), sources);
  const [first, second] = await Promise.all([resolve("claude-subscription"), resolve("claude-subscription")]);
  expect([first.reveal(), second.reveal()]).toEqual(["claude-token", "claude-token"]);
  expect(reads).toEqual(["claude"]);
});

test("missing or expiring credentials fail with their source", async () => {
  await expect(credentialResolver({}, fakeSources(null).sources)("claude-subscription")).rejects.toThrow(/not signed in/);
  await expect(credentialResolver({}, fakeSources(signIn(now + 60_000)).sources)("claude-subscription")).rejects.toThrow(/expires within 5 minutes/);
});

test("serializing or inspecting a credential never exposes its value", () => {
  const key = "secret-canary";
  const secret = Secret.parse(key);
  expect(JSON.stringify(secret)).not.toContain(key);
  expect(inspect(secret)).not.toContain(key);
});
