/**
 * The host's embedded OpenCode. It reads the user's global OpenCode config, but no project or Claude config and no
 * Claude instructions, and keeps an in-memory database holding only the active credential of each provider a run uses.
 * Judge and optimizer calls run on it as one-off sessions that may use no tool; a sandboxed session gets its provider's
 * config and API key from it.
 */
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { Secret } from "../credentials.ts";
import type { ResolveCredential } from "../credentials.ts";
import type { SessionLaunch } from "../environment.ts";
import type { Model, ModelReport, PermissionRule } from "../models.ts";
import { StoredCredential, clientModel } from "./schema.ts";
import type { LaunchCredential } from "./schema.ts";

const execFileAsync = promisify(execFile);

/** One model call outside a session: the prompt's answer, its cost and its tokens. */
export type ModelCaller = (prompt: string, signal?: AbortSignal) => Promise<ModelReport>;

type Location = { location: { directory: string } };
type SessionID = { sessionID: string };

/** The parts of an OpenCode client the host uses. */
export type HostClient = AsyncDisposable & {
  sessions: {
    create(input: Location & { model: ReturnType<typeof clientModel>; permissions: Array<PermissionRule> }): Promise<{ id: string }>;
    generate(input: SessionID & { prompt: string }, options?: { signal?: AbortSignal }): Promise<{ text: string; cost?: number | undefined; tokens: { input: number; output: number; reasoning: number } }>;
    interrupt(input: SessionID): Promise<object | void>;
    remove(input: SessionID): Promise<object | void>;
  };
  model: { list(input: Location): Promise<{ data: ReadonlyArray<{ providerID: string; id: string }> }> };
  provider: { get(input: Location & { providerID: string }): Promise<{ data: { settings?: unknown } }> };
  credential: { create(input: { integrationID: string; label?: string; value: StoredCredential["value"]; activate: boolean }): Promise<object | void> };
  config: { get(): Promise<ReadonlyArray<unknown>> };
};

export type HostEffects = {
  /** Starts OpenCode with `configDirectory` as its global config directory. */
  start(configDirectory: string): Promise<HostClient>;
  /** The stored credentials of a provider as JSON, as `opencode auth export <providerID>` prints them. */
  readCredentials(providerID: string): Promise<string>;
  /** How long a model may take to be listed once its provider is signed in. */
  listTimeoutMs: number;
};

type Host = {
  client: HostClient;
  /** An empty directory every one-off session runs in. */
  directory: string;
  /** The active stored credential of each provider the host was opened for, if OpenCode stores one. */
  credentials: ReadonlyMap<string, StoredCredential>;
  [Symbol.asyncDispose](): Promise<void>;
};

const modelName = (model: Model) => `${model.providerID}/${model.id}`;

async function activeCredential(providerID: string, effects: Pick<HostEffects, "readCredentials">): Promise<StoredCredential | undefined> {
  const subject = `\`opencode auth export ${providerID}\``;
  let raw: string;
  try {
    raw = await effects.readCredentials(providerID);
  } catch {
    throw new Error(`could not read ${subject}; sign in to ${providerID} with \`opencode auth login\``);
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    throw new Error(`${subject} is not valid JSON`);
  }
  // Never quotes the value: it holds the credential.
  const parsed = z.array(StoredCredential).safeParse(decoded);
  if (!parsed.success) {
    throw new Error(`unexpected format in ${subject}`);
  }
  return parsed.data.find((credential) => credential.active);
}

async function waitUntilListed(client: HostClient, model: Model, directory: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { data } = await client.model.list({ location: { directory } });
    if (data.some((info) => info.providerID === model.providerID && info.id === model.id)) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`OpenCode lists no model ${modelName(model)} after ${timeoutMs / 1000}s; check that you are signed in to ${model.providerID} and that it serves ${model.id}`);
    }
    await sleep(250);
  }
}

/**
 * Starts OpenCode for `models`: stores the active credential of each of their providers and waits until OpenCode lists
 * every model. Dispose it to stop OpenCode and remove its directories.
 */
async function openHost(models: ReadonlyArray<Model>, effects: HostEffects): Promise<Host> {
  await using resources = new AsyncDisposableStack();
  const root = await realpath(await mkdtemp(join(tmpdir(), "evals-opencode-")));
  resources.defer(() => rm(root, { recursive: true, force: true }));
  const configDirectory = join(root, "config");
  const directory = join(root, "scratch");
  await Promise.all([mkdir(configDirectory), mkdir(directory)]);
  const client = resources.use(await effects.start(configDirectory));
  const credentials = new Map<string, StoredCredential>();
  for (const providerID of new Set(models.map((model) => model.providerID))) {
    const credential = await activeCredential(providerID, effects);
    if (credential !== undefined) {
      await client.credential.create({ integrationID: credential.integrationID, ...(credential.label !== undefined && { label: credential.label }), value: credential.value, activate: true });
      credentials.set(providerID, credential);
    }
  }
  for (const model of models) {
    await waitUntilListed(client, model, directory, effects.listTimeoutMs);
  }
  const owned = resources.move();
  return { client, directory, credentials, [Symbol.asyncDispose]: () => owned.disposeAsync() };
}

/** Every secret string of a stored credential. */
function credentialSecrets(credential: StoredCredential | undefined): Array<Secret> {
  switch (credential?.value.type) {
    case "key":
      return [Secret.parse(credential.value.key)];
    case "oauth":
      return [credential.value.access, credential.value.refresh].flatMap((value) => (value === "" ? [] : [Secret.parse(value)]));
    default:
      return [];
  }
}

/** Whether `value` holds a secret of any credential the host stores. */
function holdsCredential(host: Pick<Host, "credentials">, value: unknown): boolean {
  return [...host.credentials.values()].flatMap(credentialSecrets).some((secret) => secret.occursIn(value));
}

/** The closing instruction of a prompt whose answer must be one JSON value matching `schema`. */
export function jsonReplyInstruction(schema: object): string {
  return `# Answer format\n\nAnswer with one JSON value and nothing else, matching this JSON schema:\n\n${JSON.stringify(schema)}`;
}

/** A reply without the one markdown code fence around it, if it has one. */
export function unfence(reply: string): string {
  return /^\s*```[\w-]*\n([\s\S]*?)\n```\s*$/.exec(reply)?.[1] ?? reply;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Asks `model` once, in a fresh session that may use no tool, and removes the session afterwards. Aborting `signal`
 * interrupts the call. Rejects when the call fails, and without quoting it when the reply or error holds a credential.
 */
async function callModel(host: Pick<Host, "client" | "directory" | "credentials">, model: Model, prompt: string, signal?: AbortSignal): Promise<ModelReport> {
  signal?.throwIfAborted();
  const { client } = host;
  const session = await client.sessions.create({
    location: { directory: host.directory },
    model: clientModel(model),
    permissions: [{ action: "*", resource: "*", effect: "deny" }],
  });
  const interrupt = () => void client.sessions.interrupt({ sessionID: session.id }).catch(() => {});
  signal?.addEventListener("abort", interrupt, { once: true });
  try {
    const reply = await client.sessions.generate({ sessionID: session.id, prompt }, signal && { signal });
    if (holdsCredential(host, reply.text)) {
      throw new Error("the model reply holds the model credential");
    }
    return modelReport(model, reply);
  } catch (error) {
    signal?.throwIfAborted();
    if (holdsCredential(host, message(error))) {
      // The original exception may hold the credential in its message or cause.
      // oxlint-disable-next-line eslint/preserve-caught-error
      throw new Error("the model error holds the model credential");
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", interrupt);
    await client.sessions.remove({ sessionID: session.id }).catch(() => {});
  }
}

function modelReport(model: Model, reply: Awaited<ReturnType<HostClient["sessions"]["generate"]>>): ModelReport {
  return {
    response: reply.text,
    model: { providerID: model.providerID, id: model.id, variant: model.variant ?? "default" },
    costUSD: reply.cost ?? 0,
    tokens: { input: reply.tokens.input, output: reply.tokens.output, reasoning: reply.tokens.reasoning },
  };
}

const ProviderSettings = z.looseObject({ baseURL: z.url().optional(), resourceName: z.string().min(1).optional() });

/** The host a provider's model calls reach, from OpenCode's resolved settings: its `baseURL`, else its Azure resource. */
function providerAllowedHost(providerID: string, settings: unknown): string {
  const parsed = ProviderSettings.safeParse(settings ?? {});
  const { baseURL, resourceName } = parsed.success ? parsed.data : {};
  if (baseURL !== undefined) {
    return new URL(baseURL).host;
  }
  if (resourceName !== undefined) {
    return `${resourceName}.openai.azure.com`;
  }
  throw new Error(`cannot tell which host ${providerID} calls; set its \`baseURL\` in your OpenCode config`);
}

const ConfigDocument = z.object({ type: z.literal("document"), info: z.object({ providers: z.record(z.string(), z.record(z.string(), z.json())).optional() }) });

/** The provider's block of the user's OpenCode config, from the last config document that has one. */
async function providerConfig(client: HostClient, providerID: string): Promise<Record<string, z.core.util.JSONType> | undefined> {
  const entries: ReadonlyArray<unknown> = await client.config.get();
  return entries.flatMap((entry) => {
    const document = ConfigDocument.safeParse(entry);
    const block = document.success ? document.data.info.providers?.[providerID] : undefined;
    return block === undefined ? [] : [block];
  }).at(-1);
}

/** The Claude Code executable shipped by the SDK's platform dependency. */
export async function claudeCodeExecutable(): Promise<string> {
  const sdk = import.meta.resolve("@anthropic-ai/claude-agent-sdk");
  const name = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  const manifest = findPackageJSON(name, sdk);
  if (manifest === undefined) {
    throw new Error(`cannot resolve ${name} from the Claude Agent SDK`);
  }
  return realpath(join(dirname(manifest), "claude"));
}

export type SessionAuthEffects = { resolveCredential: ResolveCredential; executable: () => Promise<string> };

/** The OpenCode config every sandboxed session starts with: its model, no sharing, and the agent's step cap. */
const sessionConfig = (model: Model, agent: string, maxSteps: number) => ({
  model: `${model.providerID}/${model.id}`, share: "disabled", agents: { [agent]: { steps: maxSteps } },
});

/** How a sandboxed session signs in to a `claude-agent` model: Claude Code on the host's Claude subscription. */
async function subscriptionLaunch(model: Model, effects: SessionAuthEffects): Promise<SessionLaunch> {
  const secret = await effects.resolveCredential("claude-subscription");
  const program = await effects.executable();
  return {
    allowedHosts: ["api.anthropic.com"],
    extraReadPaths: [program],
    containsCredential: secret.occursIn,
    request: (agent, maxSteps) => ({ kind: "subscription", model: { ...model, providerID: "claude-agent" }, config: sessionConfig(model, agent, maxSteps), token: secret.reveal(), executable: program }),
  };
}

/**
 * The credential a sandboxed session signs in to `providerID` with: its stored API key. Refuses a provider OpenCode
 * stores no credential for, since the session could not sign in; an OAuth sign-in, which concurrent sandboxes would
 * refresh under each other and the user's OpenCode; and one an outside program holds.
 */
function sandboxCredential(providerID: string, stored: StoredCredential | undefined): LaunchCredential {
  if (stored === undefined) {
    throw new Error(`${providerID} has no active API key in OpenCode; sign in to it with \`opencode auth login\``);
  }
  switch (stored.value.type) {
    case "key":
      return { integrationID: stored.integrationID, value: stored.value };
    case "oauth":
      throw new Error(`${providerID} signs in with OAuth, which sandboxed sessions cannot share; sign in to it with an API key with \`opencode auth login\``);
    case "external":
      throw new Error(`${providerID} signs in through a program outside OpenCode, which a sandboxed session cannot run`);
    default:
      return stored.value satisfies never;
  }
}

/**
 * How a sandboxed session signs in to an OpenCode provider's `model`: the provider's block of the user's OpenCode
 * config and its stored API key, reaching only the host OpenCode's resolved settings name.
 */
async function configuredLaunch(host: Pick<Host, "client" | "directory" | "credentials">, model: Model): Promise<SessionLaunch> {
  const credential = sandboxCredential(model.providerID, host.credentials.get(model.providerID));
  const block = await providerConfig(host.client, model.providerID);
  const provider = await host.client.provider.get({ providerID: model.providerID, location: { directory: host.directory } });
  const allowedHost = providerAllowedHost(model.providerID, provider.data.settings);
  return {
    allowedHosts: [allowedHost],
    extraReadPaths: [],
    containsCredential: Secret.parse(credential.value.key).occursIn,
    request: (agent, maxSteps) => ({
      kind: "configured",
      model,
      config: { ...sessionConfig(model, agent, maxSteps), ...(block !== undefined && { providers: { [model.providerID]: block } }) },
      credential,
    }),
  };
}

/** Calls to one model on a host opened for it alone. Dispose it to stop OpenCode. */
export type SingleModelAccess = AsyncDisposable & { call: ModelCaller };

/** Opens the host for `model` and binds calls to it. */
export async function openModelCaller(model: Model, effects: HostEffects): Promise<SingleModelAccess> {
  const host = await openHost([model], effects);
  return { call: (prompt, signal) => callModel(host, model, prompt, signal), [Symbol.asyncDispose]: () => host[Symbol.asyncDispose]() };
}

/** A run's judge and optimizer calls, and how its sandboxed sessions sign in. Dispose it to stop OpenCode. */
export type RunModelAccess = AsyncDisposable & { model: ModelCaller; session: SessionLaunch };

/**
 * Opens the host for a run whose calls go to `model` and whose sessions run on `sessionModel`. A `claude-agent` session
 * signs in through Claude Code, so the host needs no OpenCode sign-in for it; any other session model is listed and its
 * provider signed in alongside `model`.
 */
export async function openRunAccess(model: Model, sessionModel: Model, effects: HostEffects & SessionAuthEffects): Promise<RunModelAccess> {
  await using resources = new AsyncDisposableStack();
  const subscription = sessionModel.providerID === "claude-agent";
  const host = resources.use(await openHost(subscription ? [model] : [model, sessionModel], effects));
  const session = subscription ? await subscriptionLaunch(sessionModel, effects) : await configuredLaunch(host, sessionModel);
  const owned = resources.move();
  return { model: (prompt, signal) => callModel(host, model, prompt, signal), session, [Symbol.asyncDispose]: () => owned.disposeAsync() };
}

/** The user's global OpenCode config file, if there is one: the last of `opencode.json` and `opencode.jsonc` that exists. */
export async function userConfigFile(env: NodeJS.ProcessEnv, home: string): Promise<string | undefined> {
  const xdg = env.XDG_CONFIG_HOME;
  const directory = join(xdg && isAbsolute(xdg) ? xdg : join(home, ".config"), "opencode");
  const found: Array<string> = [];
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const file = join(directory, name);
    if (await lstat(file).then(() => true, () => false)) {
      found.push(file);
    }
  }
  return found.at(-1);
}

/**
 * Effects that start OpenCode on the user's global config file and read their stored credentials. OpenCode loads no
 * project or Claude config and no Claude instructions, and fetches no model catalog.
 */
export function userHostEffects(env: NodeJS.ProcessEnv, configFile: string | undefined): HostEffects {
  return {
    async start(configDirectory) {
      // Loaded here, not at the top, so importing this module does not load OpenCode.
      const { OpenCode } = await import("@opencode/sdk");
      return OpenCode.create({
        database: { path: ":memory:" },
        config: { directory: configDirectory, project: false, claude: false, ...(configFile !== undefined && { file: configFile }) },
        instructions: { claude: false },
        models: { fetch: false },
        fs: { filewatcher: false },
        events: { persist: false },
      });
    },
    readCredentials: async (providerID) => (await execFileAsync("opencode", ["auth", "export", providerID], { env, encoding: "utf8" })).stdout,
    listTimeoutMs: 60_000,
  };
}
