import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { safeParseJson } from "../json.ts";

const execFileAsync = promisify(execFile);
function containsSecret(value: unknown, secret: string): boolean {
  if (typeof value === "string") {
    return value.includes(secret);
  }
  return typeof value === "object" && value !== null
    && Object.entries(value).some(([key, entry]) => key.includes(secret) || containsSecret(entry, secret));
}

export const Secret = z.string().min(1).transform((value) => ({
  reveal: () => value,
  occursIn: (data: unknown) => containsSecret(data, value),
}));
export type Secret = z.infer<typeof Secret>;

const ClaudeCodeCredentials = z.object({ claudeAiOauth: z.object({ accessToken: Secret, expiresAt: z.int().positive() }) });
const CLAUDE_TOKEN_MIN_TTL_MS = 5 * 60_000;

const CredentialId = z.enum(["claude-subscription"]);
type CredentialId = z.infer<typeof CredentialId>;
export type ResolveCredential = (id: CredentialId, signal?: AbortSignal) => Promise<Secret>;
type CredentialOverrides = Partial<Record<CredentialId, Secret>>;

const Override = z.string().trim().transform((value) => value === "" ? undefined : Secret.parse(value)).optional();
const CredentialEnvironment = z.object({
  EVALS_CLAUDE_CODE_OAUTH_TOKEN: Override,
}).transform(({ EVALS_CLAUDE_CODE_OAUTH_TOKEN }): CredentialOverrides => ({
  ...(EVALS_CLAUDE_CODE_OAUTH_TOKEN && { "claude-subscription": EVALS_CLAUDE_CODE_OAUTH_TOKEN }),
}));

/** Reads the host's stored credentials on demand. */
export type CredentialSources = {
  readClaudeCredentials(): Promise<string | null>;
  now(): number;
};

/** Takes credential overrides out of `env` so child processes never inherit them. Blank values count as unset. */
export function takeCredentialOverrides(env: NodeJS.ProcessEnv): CredentialOverrides {
  const overrides = CredentialEnvironment.parse(env);
  delete env.EVALS_CLAUDE_CODE_OAUTH_TOKEN;
  return overrides;
}

/** Parses a credential without quoting its value in errors. */
function parseSecret<T>(raw: string, schema: z.ZodType<T>, subject: string): T {
  // Never quotes the value or the parse error: both can hold the credential.
  const parsed = safeParseJson(raw, schema);
  if (parsed.kind === "json") {
    throw new Error(`${subject} is not valid JSON`);
  }
  if (parsed.kind === "schema") {
    throw new Error(`unexpected format in ${subject}`);
  }
  return parsed.data;
}

async function readSecretSource<T>(subject: string, read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  try {
    return await read();
  } catch {
    signal?.throwIfAborted();
    throw new Error(`could not read ${subject}`);
  }
}

async function claudeCodeToken(sources: CredentialSources, signal?: AbortSignal): Promise<Secret> {
  const subject = "Claude Code's stored sign-in";
  const raw = await readSecretSource(subject, () => sources.readClaudeCredentials(), signal);
  if (raw === null) {
    throw new Error("Claude Code is not signed in on this host; sign in with `claude auth login` or set EVALS_CLAUDE_CODE_OAUTH_TOKEN");
  }
  const { claudeAiOauth } = parseSecret(raw, ClaudeCodeCredentials, subject);
  if (claudeAiOauth.expiresAt <= sources.now() + CLAUDE_TOKEN_MIN_TTL_MS) {
    throw new Error("Claude Code's access token expires within 5 minutes; refresh it by running `claude`, or set EVALS_CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`");
  }
  return claudeAiOauth.accessToken;
}

/** One invocation shares a successful credential lookup among the roles that need it. */
export function credentialResolver(overrides: CredentialOverrides, sources: CredentialSources): ResolveCredential {
  const pending = new Map<CredentialId, Promise<Secret>>();
  const stores = {
    "claude-subscription": claudeCodeToken,
  } satisfies Record<CredentialId, (sources: CredentialSources, signal?: AbortSignal) => Promise<Secret>>;
  return async (id, signal) => {
    signal?.throwIfAborted();
    const override = overrides[id];
    if (override !== undefined) {
      return override;
    }
    const known = pending.get(id);
    if (known !== undefined) {
      return known;
    }
    const lookup = stores[id](sources, signal).catch((error: unknown) => {
      pending.delete(id);
      throw error;
    });
    pending.set(id, lookup);
    return lookup;
  };
}

async function unlessMissing(read: Promise<string>, code: string | number): Promise<string | null> {
  try {
    return await read;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === code) {
      return null;
    }
    throw error;
  }
}

function claudeCredentialsReader(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): () => Promise<string | null> {
  switch (platform) {
    case "darwin":
      // `security` exits with 44 when the keychain has no such item.
      return () => unlessMissing(execFileAsync("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { env, encoding: "utf8" }).then(({ stdout }) => stdout), 44);
    case "linux":
      return () => unlessMissing(readFile(join(home, ".claude", ".credentials.json"), "utf8"), "ENOENT");
    default:
      throw new Error(`evals reads Claude Code's sign-in on macOS or Linux; ${platform} is not supported`);
  }
}

export function hostCredentialSources(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): CredentialSources {
  return {
    readClaudeCredentials: () => claudeCredentialsReader(platform, env, home)(),
    now: () => Date.now(),
  };
}
