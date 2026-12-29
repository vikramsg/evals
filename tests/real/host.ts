import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Model, OpenCodeHarness } from "../../src/models.ts";
import { openRunAccess } from "../../src/opencode/host.ts";
import type { HostEffects, RunModelAccess } from "../../src/opencode/host.ts";
import { openCodeHarness } from "../../src/opencode/session.ts";
import { openSandbox, sessionRuntime } from "../../src/sandbox.ts";
import type { Runtime, Sandbox } from "../../src/sandbox.ts";
import { startFakeUpstream } from "./fake-upstream.ts";

export const fakeRealKey = "fake-real-key-0123456789";

const id = "gpt-6.2-sol";
const model: Model = { providerID: "azure", id, variant: "high" };

const harness: OpenCodeHarness = { kind: "opencode", model, agent: "build", permissions: [{ action: "question", resource: "*", effect: "deny" }] };

/**
 * Effects that start OpenCode on a config with only an Azure provider at `baseURL`, which stores `fakeRealKey` as its
 * active credential.
 */
export function fakeAzureEffects(baseURL: string, models: ReadonlyArray<string>): HostEffects {
  const config = { providers: { azure: { settings: { transport: "http", baseURL }, models: Object.fromEntries(models.map((id) => [id, { settings: { reasoningSummary: "auto" } }])) } } };
  return {
    async start(configDirectory) {
      const { OpenCode } = await import("@opencode/sdk");
      return OpenCode.create({
        database: { path: ":memory:" },
        config: { directory: configDirectory, project: false, claude: false, content: JSON.stringify(config) },
        instructions: { claude: false },
        models: { fetch: false },
        fs: { filewatcher: false },
        events: { persist: false },
      });
    },
    readCredentials: async () => JSON.stringify([{ id: "c", integrationID: "azure", label: "fake", active: true, value: { type: "key", key: fakeRealKey } }]),
    listTimeoutMs: 30_000,
  };
}

/**
 * What every runner of the real host shares: the host's model access, the sandbox and runtime, the sessions root, and
 * the stack that owns the runners.
 */
type SharedSessions = { access: RunModelAccess; sandbox: Sandbox; runtime: Runtime; sessionsRoot: string; resources: AsyncDisposableStack };

/** A runner with `permissions`, opened through the OpenCode harness on the shared access and sandbox, which the real host closes. */
async function sharedRunner(shared: SharedSessions, permissions: OpenCodeHarness["permissions"]) {
  const { access, sandbox, runtime, sessionsRoot, resources } = shared;
  const adapter = openCodeHarness({ ...harness, permissions }, async () => ({ model: access.model, session: access.session, [Symbol.asyncDispose]: async () => {} }), {
    sessionRuntime: async () => runtime,
    openSandbox: async () => ({ run: (policy, command, signal) => sandbox.run(policy, command, signal), [Symbol.asyncDispose]: async () => {} }),
  });
  const models = await adapter.open(model, resources);
  return models.openSessionRunner({ maxStepsPerSession: 20, entrypoint: runtime.entrypoint, repository: runtime.repository, runs: runtime.runs, sessionsRoot, resources });
}

/** The real sandbox in front of a fake Azure model endpoint on loopback, its only allowed host. Dispose it to stop them and remove its sessions. */
export async function startRealHost() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "evals-real-")));
  const repository = join(root, "source");
  const runs = join(root, "runs");
  const sessionsRoot = join(root, "sessions");
  for (const directory of [repository, runs, sessionsRoot]) {
    await mkdir(directory);
    await writeFile(join(directory, "canary"), directory);
  }
  const packageRoot = resolve(import.meta.dirname, "../..");
  const runtime = await sessionRuntime(process.env.EVALS_TEST_ENTRYPOINT ?? join(packageRoot, "src", "cli.ts"), repository, runs);
  const upstream = await startFakeUpstream(id);
  const opencode = await openRunAccess(model, model, {
    ...fakeAzureEffects(upstream.url.href, [id]),
    resolveCredential: () => Promise.reject(new Error("no Claude subscription in real tests")),
    executable: () => Promise.reject(new Error("no Claude Code in real tests")),
  });
  const { allowedHosts } = opencode.session;
  const sandbox = await openSandbox(allowedHosts);
  const runners = new AsyncDisposableStack();
  const shared: SharedSessions = { access: opencode, sandbox, runtime, sessionsRoot, resources: runners };
  // The task sessions' runner, with the sandbox and runtime it runs in.
  const host = Object.assign(await sharedRunner(shared, harness.permissions), { sandbox, runtime, sessionsRoot });
  return {
    host,
    /** A runner on the shared sandbox with `permissions`; the real host closes the sandbox. */
    runner: (permissions: OpenCodeHarness["permissions"]) => sharedRunner(shared, permissions),
    allowedHosts,
    upstream,
    packageRoot,
    repository,
    async [Symbol.asyncDispose]() {
      await runners.disposeAsync();
      await sandbox[Symbol.asyncDispose]();
      await opencode[Symbol.asyncDispose]();
      await upstream[Symbol.asyncDispose]();
      await rm(root, { recursive: true, force: true });
    },
  };
}
