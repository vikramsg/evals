import { access } from "node:fs/promises";
import { describe, expect, test } from "vitest";
import type { Model } from "../src/models.ts";
import { openModelCaller, openRunAccess, unfence } from "../src/opencode/host.ts";
import type { StoredCredential } from "../src/opencode/schema.ts";
import { fakeEffects, fakeSessionLaunch, storedKey } from "./opencode-fakes.ts";
import type { FakeOpenCode } from "./opencode-fakes.ts";

const azure: Model = { providerID: "azure", id: "gpt", variant: "low" };
const anthropic: Model = { providerID: "anthropic", id: "sonnet" };
const claude: Model = { providerID: "claude-agent", id: "haiku" };
const stores = {
  azure: JSON.stringify([
    { id: "1", integrationID: "azure", label: "old", active: false, value: { type: "key", key: "stale-key" } },
    { id: "2", integrationID: "azure", label: "work", active: true, value: { type: "key", key: "azure-key" } },
  ]),
  anthropic: JSON.stringify([{ id: "3", integrationID: "anthropic", active: true, value: { type: "key", key: "anthropic-key" } }]),
};
const anthropicSettings: FakeOpenCode["providers"] = { anthropic: { settings: { baseURL: "https://api.anthropic.com/v1" } } };

/** Fake host effects that record the config directory OpenCode starts in. */
function recordedEffects(fake: FakeOpenCode, stored: Record<string, string | Error> = stores) {
  const fakes = fakeEffects(fake, stored);
  const started = { directory: "" };
  const start = fakes.effects.start;
  fakes.effects.start = async (configDirectory) => ((started.directory = configDirectory), start(configDirectory));
  return { ...fakes, started };
}

/** Whether OpenCode was stopped and its directory removed. */
async function stopped({ calls, started }: ReturnType<typeof recordedEffects>) {
  const removed = await access(started.directory).then(() => false, () => true);
  return calls.at(-1)?.[0] === "close" && removed;
}

describe("openRunAccess", () => {
  test("stores only the active credential of each provider and waits until both models are listed", async () => {
    const { effects, calls, reads } = recordedEffects({ models: [azure, anthropic], providers: anthropicSettings });
    await using _ = await openRunAccess(azure, anthropic, effects);
    expect(reads).toEqual(["azure", "anthropic"]);
    expect(calls.filter(([method]) => method === "credential.create").map(([, input]) => input)).toEqual([
      { integrationID: "azure", label: "work", value: { type: "key", key: "azure-key", metadata: {} }, activate: true },
      { integrationID: "anthropic", value: { type: "key", key: "anthropic-key", metadata: {} }, activate: true },
    ]);
  });

  test("names the model OpenCode does not list in time, and stops OpenCode and removes its directory", async () => {
    const fakes = recordedEffects({ models: [azure], providers: anthropicSettings });
    await expect(openRunAccess(azure, anthropic, fakes.effects)).rejects.toThrow(/lists no model anthropic\/sonnet/);
    expect(await stopped(fakes)).toBe(true);
  });

  test("an unreadable or malformed store fails with its source and never quotes it", async () => {
    for (const [stored, error] of [
      [{ azure: new Error("Integration not found: azure") }, /could not read `opencode auth export azure`; sign in/],
      [{ azure: "secret-canary" }, /`opencode auth export azure` is not valid JSON/],
      [{ azure: '[{"active":true,"value":{"type":"oauth","access":"secret-canary"}}]' }, /unexpected format in `opencode auth export azure`/],
    ] as const) {
      const opening = openRunAccess(azure, azure, recordedEffects({ models: [azure] }, stored).effects);
      await expect(opening).rejects.toThrow(error);
      await expect(opening).rejects.not.toThrow("secret-canary");
    }
  });

  test("a claude-agent session runs on the Claude subscription without an OpenCode claude-agent sign-in", async () => {
    const { effects, reads, calls } = recordedEffects({ models: [azure] });
    await using run = await openRunAccess(azure, claude, effects);
    expect(reads).toEqual(["azure"]);
    expect(calls.filter(([method]) => method === "model.list").length).toBe(1);
    expect(run.session.allowedHosts).toEqual(["api.anthropic.com"]);
    expect(run.session.containsCredential("got oauth-token")).toBe(true);
  });

  test("a configured session reaches the host of OpenCode's settings for its directory and hides only its key", async () => {
    const { effects, calls } = recordedEffects({ models: [azure, anthropic], providers: anthropicSettings });
    await using run = await openRunAccess(azure, anthropic, effects);
    const inputs = (method: string) => calls.filter(([name]) => name === method).map(([, input]) => input);
    // OpenCode resolves a provider's settings only for a directory: the one models are listed in.
    expect(inputs("provider.get")).toEqual([{ providerID: "anthropic", location: { directory: expect.any(String) } }]);
    expect(inputs("provider.get")).toEqual([expect.objectContaining(inputs("model.list")[0])]);
    expect(run.session.allowedHosts).toEqual(["api.anthropic.com"]);
    expect([run.session.containsCredential("got anthropic-key"), run.session.containsCredential("got azure-key")]).toEqual([true, false]);
  });

  test("a configured Azure session without a base URL reaches its resource's host", async () => {
    const launch = await fakeSessionLaunch(azure, { providers: { azure: { settings: { resourceName: "r" } } } }, [["azure", storedKey("azure", "azure-key")]]);
    expect(launch.allowedHosts).toEqual(["r.openai.azure.com"]);
  });

  test("refuses a provider OpenCode stores no API key for, and stops OpenCode", async () => {
    const fakes = recordedEffects({ models: [anthropic], providers: anthropicSettings }, {});
    await expect(openRunAccess(anthropic, anthropic, fakes.effects)).rejects.toThrow(/anthropic has no active API key in OpenCode/);
    expect(await stopped(fakes)).toBe(true);
  });

  test("refuses an OAuth sign-in or one an outside program holds, and stops OpenCode", async () => {
    const values: Array<[StoredCredential["value"], RegExp]> = [
      [{ type: "oauth", methodID: "chatgpt", refresh: "r", access: "a", expires: 0, metadata: {} }, /signs in with OAuth/],
      [{ type: "external", methodID: "gh", metadata: {} }, /signs in through a program outside OpenCode/],
    ];
    for (const [value, error] of values) {
      const fakes = recordedEffects({ models: [anthropic], providers: anthropicSettings }, { anthropic: JSON.stringify([{ integrationID: "anthropic", active: true, value }]) });
      await expect(openRunAccess(anthropic, anthropic, fakes.effects)).rejects.toThrow(error);
      expect(await stopped(fakes)).toBe(true);
    }
  });

  test("a configured Azure session with a base URL reaches its host, not its resource's", async () => {
    const settings = { baseURL: "https://westeurope.api.cognitive.microsoft.com/openai/v1", resourceName: "r" };
    const launch = await fakeSessionLaunch(azure, { providers: { azure: { settings } } }, [["azure", storedKey("azure", "azure-key")]]);
    expect(launch.allowedHosts).toEqual(["westeurope.api.cognitive.microsoft.com"]);
  });

  test("a provider whose settings name no host, or a malformed one, cannot start a session", async () => {
    for (const settings of [undefined, { baseURL: "not a url" }]) {
      const launching = fakeSessionLaunch({ providerID: "unknown", id: "m" }, { providers: { unknown: { ...(settings && { settings }) } } }, [["unknown", storedKey("unknown", "unknown-key")]]);
      await expect(launching).rejects.toThrow(/cannot tell which host unknown calls; set its `baseURL`/);
    }
  });
});

describe("openModelCaller", () => {
  test("asks in a fresh session that may use no tool, reports cost and tokens, and removes the session", async () => {
    const { effects, calls } = recordedEffects({ models: [azure], generate: async () => ({ text: "answer", cost: 0.01 }) });
    await using model = await openModelCaller(azure, effects);
    expect(await model.call("question")).toEqual({ response: "answer", model: { providerID: "azure", id: "gpt", variant: "low" }, costUSD: 0.01, tokens: { input: 10, output: 5, reasoning: 1 } });
    expect(calls.filter(([method]) => method.startsWith("sessions."))).toEqual([
      ["sessions.create", { location: { directory: expect.any(String) }, model: { providerID: "azure", id: "gpt", variant: "low" }, permissions: [{ action: "*", resource: "*", effect: "deny" }] }],
      ["sessions.generate", { sessionID: "ses_1", prompt: "question" }],
      ["sessions.remove", { sessionID: "ses_1" }],
    ]);
  });

  test("a model that reports no cost costs nothing, and a variant left out is reported as the default", async () => {
    const plain = { providerID: "azure", id: "gpt" };
    await using model = await openModelCaller(plain, recordedEffects({ models: [plain], generate: async () => ({ text: "answer" }) }).effects);
    expect(await model.call("question")).toMatchObject({ costUSD: 0, model: { variant: "default" } });
  });

  test("aborting interrupts the call, and the session is still removed", async () => {
    const started = Promise.withResolvers<void>();
    const { effects, calls } = recordedEffects({
      models: [azure],
      generate: (_prompt, signal) => new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        started.resolve();
      }),
    });
    await using model = await openModelCaller(azure, effects);
    const stop = new AbortController();
    const calling = model.call("question", stop.signal);
    await started.promise;
    stop.abort(new Error("stopped"));
    await expect(calling).rejects.toThrow("stopped");
    expect(calls.map(([method]) => method).filter((method) => method.startsWith("sessions."))).toEqual(["sessions.create", "sessions.generate", "sessions.interrupt", "sessions.remove"]);
  });

  test("a reply or error that holds the stored key is refused without quoting it", async () => {
    for (const generate of [async () => ({ text: "the key is azure-key" }), async () => {
      throw new Error("401 for azure-key");
    }]) {
      await using model = await openModelCaller(azure, recordedEffects({ models: [azure], generate }).effects);
      const calling = model.call("question");
      await expect(calling).rejects.toThrow(/holds the model credential/);
      await expect(calling).rejects.not.toThrow("azure-key");
    }
  });
});

test("unfence removes one outer markdown code fence and leaves other text alone", () => {
  expect(unfence('```json\n{"a":1}\n```')).toBe('{"a":1}');
  expect(unfence('```\n{"a":1}\n```\n')).toBe('{"a":1}');
  expect(unfence('{"a":"```"}')).toBe('{"a":"```"}');
});
