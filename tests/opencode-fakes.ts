import { Secret } from "../src/credentials.ts";
import type { SessionLaunch } from "../src/opencode/host.ts";
import type { Model } from "../src/models.ts";
import { openRunAccess } from "../src/opencode/host.ts";
import type { HostClient, HostEffects, SessionAuthEffects } from "../src/opencode/host.ts";
import type { StoredCredential } from "../src/opencode/schema.ts";

/** What a fake OpenCode serves: each provider's settings and config block, and the models it lists. */
type Settings = Record<string, string>;

export type FakeOpenCode = {
  providers?: Record<string, { settings?: Settings; config?: { settings?: Settings; models?: Record<string, { settings: Settings }> } }>;
  models?: ReadonlyArray<Model>;
  /** Answers each generate call; defaults to an empty reply. */
  generate?: (prompt: string, signal: AbortSignal | undefined) => Promise<{ text: string; cost?: number }>;
};

/** Every call a fake OpenCode client received, by method. */
export type FakeCalls = Array<[string, unknown]>;

/** Records that the client received `input` on `method`. */
function record(calls: FakeCalls, method: string, input: unknown): void {
  calls.push([method, input]);
}

/** An in-process OpenCode client serving `fake`, recording each call. */
export function fakeHostClient(fake: FakeOpenCode = {}) {
  const calls: FakeCalls = [];
  let sessions = 0;
  const providers = fake.providers ?? {};
  const client: HostClient = {
    credential: { create: async (input: unknown) => record(calls, "credential.create", input) },
    model: {
      list: async (input: unknown) => {
        record(calls, "model.list", input);
        return { data: (fake.models ?? []).map(({ providerID, id }) => ({ providerID, id })) };
      },
    },
    provider: {
      get: async (input: { providerID: string }) => {
        record(calls, "provider.get", input);
        return { data: { id: input.providerID, settings: providers[input.providerID]?.settings } };
      },
    },
    config: {
      get: async () => [{ type: "document", path: "/home/opencode.json", info: { providers: Object.fromEntries(Object.entries(providers).flatMap(([id, { config }]) => (config ? [[id, config]] : []))) } }],
    },
    sessions: {
      create: async (input: unknown) => {
        record(calls, "sessions.create", input);
        sessions += 1;
        return { id: `ses_${sessions}` };
      },
      generate: async (input: { prompt: string }, options?: { signal?: AbortSignal }) => {
        record(calls, "sessions.generate", input);
        const reply = fake.generate === undefined ? { text: "" } : await fake.generate(input.prompt, options?.signal);
        return { text: reply.text, cost: reply.cost, tokens: { input: 10, output: 5, reasoning: 1, cache: { read: 0, write: 0 } } };
      },
      interrupt: async (input: unknown) => record(calls, "sessions.interrupt", input),
      remove: async (input: unknown) => record(calls, "sessions.remove", input),
    },
    [Symbol.asyncDispose]: async () => record(calls, "close", undefined),
  };
  return { client, calls };
}

/** A key credential OpenCode stores for `integrationID`. */
export const storedKey = (integrationID: string, key: string): StoredCredential => ({ integrationID, active: true, value: { type: "key", key, metadata: {} } });

/**
 * Host effects on a fake OpenCode, reading `stores` as each provider's `opencode auth export`, which fails with a
 * stored error; a provider without a store has no credential. A Claude subscription signs in with `oauth-token` and Claude Code at `/install/claude`.
 */
export function fakeEffects(fake: FakeOpenCode, stores: Record<string, string | Error> = {}) {
  const { client, calls } = fakeHostClient(fake);
  const reads: Array<string> = [];
  const effects: HostEffects & SessionAuthEffects = {
    start: async () => client,
    readCredentials: async (providerID) => {
      reads.push(providerID);
      const store = stores[providerID] ?? "[]";
      if (store instanceof Error) {
        throw store;
      }
      return store;
    },
    listTimeoutMs: 300,
    resolveCredential: async () => Secret.parse("oauth-token"),
    executable: async () => "/install/claude",
  };
  return { effects, calls, reads };
}

/** How a sandboxed session signs in to `model` on a fake OpenCode that lists it and stores `credentials`. */
export async function fakeSessionLaunch(model: Model, fake: FakeOpenCode = {}, credentials: ReadonlyArray<[string, StoredCredential]> = []): Promise<SessionLaunch> {
  const stores = Object.fromEntries(credentials.map(([providerID, credential]) => [providerID, JSON.stringify([credential])]));
  await using access = await openRunAccess(model, model, fakeEffects({ models: [model], ...fake }, stores).effects);
  return access.session;
}
