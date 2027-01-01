import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { captureFiles } from "../../src/harness/environment.ts";
import type { SessionJob } from "../../src/harness/environment.ts";
import { runTrial } from "../../src/runs/execution.ts";
import type { OpenCodeHarness, OutcomeSpec, SandboxPolicy, SessionReport } from "../../src/models.ts";
import type { Sandbox } from "../../src/harness/sandbox.ts";
import { SessionRequest } from "../../src/harness/opencode/schema.ts";
import { openCodeHarness } from "../../src/harness/opencode/session.ts";
import type { SessionLaunch } from "../../src/harness/opencode/host.ts";
import { fakeSessionLaunch, storedKey } from "./opencode/fakes.ts";

let dir: string;
/** Owns each test's harness models and session runners. */
let resources: AsyncDisposableStack;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "evals-trial-"));
  resources = new AsyncDisposableStack();
});
afterEach(async () => {
  await resources.disposeAsync();
  await rm(dir, { recursive: true, force: true });
});

describe("captureFiles", () => {
  test("reads files, reports deleted ones as null and refuses symlinks on the path", async () => {
    await mkdir(join(dir, "docs"));
    await writeFile(join(dir, "docs", "a.md"), "A");
    await symlink("/etc/hosts", join(dir, "link.md"));
    await symlink(join(dir, "docs"), join(dir, "linked"));
    expect(await captureFiles(dir, ["docs/a.md", "docs/gone.md"])).toEqual({ "docs/a.md": "A", "docs/gone.md": null });
    await expect(captureFiles(dir, ["link.md"])).rejects.toThrow(/not a regular file/);
    await expect(captureFiles(dir, ["linked/a.md"])).rejects.toThrow(/not a regular file/);
  });

  test("fails on a file it cannot look up, instead of reporting it deleted", async () => {
    await mkdir(join(dir, "locked"));
    await writeFile(join(dir, "locked", "a.md"), "A");
    await chmod(join(dir, "locked"), 0o000);
    try {
      await expect(captureFiles(dir, ["locked/a.md"])).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      await chmod(join(dir, "locked"), 0o755);
    }
  });
});

const azureModel = { providerID: "azure", id: "model", variant: "high" } as const;
const azureBlock = { settings: { resourceName: "resource", baseURL: "https://azure.example/openai/v1" }, models: { model: { settings: { reasoningSummary: "auto" } } } };
const azureLaunch = (key: string) => fakeSessionLaunch(azureModel, { providers: { azure: { settings: azureBlock.settings, config: azureBlock } } }, [["azure", storedKey("azure", key)]]);
const azure = await azureLaunch("azure-key");
const report: SessionReport = {
  response: "done",
  end: { kind: "finished", outcome: "succeeded" },
  models: [{ providerID: "azure", id: "model", variant: "high" }],
  filesRead: [],
  costUSD: 0.25,
  tokens: { input: 1, output: 1, reasoning: 0 },
};

/**
 * A sandbox that runs the session in-process: `behave` sees the request and returns the exit result. Every policy and
 * `PATH` prefix the sandbox is given is recorded.
 */
type SandboxRun = Awaited<ReturnType<Sandbox["run"]>>;

async function fakeHost(behave: (request: SessionRequest) => Promise<SandboxRun>, launch: SessionLaunch = azure, node = "/node") {
  const runs: Array<{ policy: SandboxPolicy; argv: ReadonlyArray<string>; env: Record<string, string>; pathPrefix: ReadonlyArray<string> }> = [];
  const sandbox: Sandbox = {
    async run(policy, { argv, env, pathPrefix = [] }) {
      runs.push({ policy, argv, env, pathPrefix });
      const { readFile } = await import("node:fs/promises");
      return behave(SessionRequest.parse(JSON.parse(await readFile(argv.at(-1)!, "utf8"))));
    },
    async [Symbol.asyncDispose]() {},
  };
  const runtime = { node, entrypoint: "/install/evals/dist/cli.js", dependencies: ["/install/node_modules"], repository: "/repo", runs: "/artifacts" };
  const harness: OpenCodeHarness = { kind: "opencode", model: azureModel, agent: "build" };
  const access = { model: () => Promise.reject(new Error("no model calls")), session: launch, [Symbol.asyncDispose]: async () => {} };
  const adapter = openCodeHarness(harness, async () => access, { sessionRuntime: async () => runtime, openSandbox: async () => sandbox });
  const models = await adapter.open(azureModel, resources);
  const host = await models.openSessionRunner({ ...runtime, maxStepsPerSession: 200, sessionsRoot: dir, resources });
  return { host, runs, runtime };
}

const succeeds = async (request: SessionRequest) => {
  await writeFile(join(request.state, "report.json"), JSON.stringify(report));
  return { exitCode: 0, stderr: "" };
};

/** A session that ends failed with OpenCode's `error`. */
const fails = (error: string) => async (request: SessionRequest) => {
  await writeFile(join(request.state, "report.json"), JSON.stringify({ ...report, end: { kind: "finished", outcome: "failed", error } }));
  return { exitCode: 0, stderr: "" };
};

const job = (prepare: SessionJob["prepare"] = async () => {}): SessionJob => ({
  seed: [],
  prompt: "Do it",
  stopCondition: { kind: "completion" },
  permissions: [],
  prepare,
  timeoutMs: 10_000,
  signal: new AbortController().signal,
});

describe("OpenCode session runner", () => {
  test("captures before removing its directories", async () => {
    const { host } = await fakeHost(async (request) => {
      await writeFile(join(request.workspace, "out.md"), "written");
      await writeFile(join(request.state, "report.json"), JSON.stringify(report));
      return { exitCode: 0, stderr: "" };
    });
    let sentConfig: unknown;
    const captured = await host.run(job(), async (workspace, session) => {
      sentConfig = session;
      return captureFiles(workspace, ["out.md"]);
    });
    expect(captured).toEqual({ kind: "ok", value: { "out.md": "written" } });
    expect(sentConfig).toEqual(report);
    expect(await readdir(dir)).toEqual([]);
  });

  test("rejects and still cleans up when the runner fails", async () => {
    const { host } = await fakeHost(async () => ({ exitCode: 1, stderr: "boom" }));
    await expect(host.run(job(), async () => "captured")).rejects.toThrow("session runner exited with 1: boom");
    expect(await readdir(dir)).toEqual([]);
  });

  test("a session OpenCode reports as failed is failed with OpenCode's reason and its cost, without a capture, and is cleaned up", async () => {
    const { host } = await fakeHost(fails("rate_limit (429): Too many requests"));
    let captured = false;
    expect(await host.run(job(), async () => (captured = true))).toEqual({ kind: "failed", error: "session ended failed: rate_limit (429): Too many requests", costUSD: 0.25 });
    expect(captured).toBe(false);
    expect(await readdir(dir)).toEqual([]);
  });

  test("captures a session the runner stopped for its stop file", async () => {
    const stopped: SessionReport = { ...report, end: { kind: "stopped", path: "sent.md" } };
    const { host } = await fakeHost(async (request) => {
      await writeFile(join(request.state, "report.json"), JSON.stringify(stopped));
      return { exitCode: 0, stderr: "" };
    });
    expect(await host.run({ ...job(), stopCondition: { kind: "file-created", path: "sent.md" } }, async (_workspace, session) => session.end)).toEqual({ kind: "ok", value: stopped.end });
  });

  test("an Azure session gets the provider's config block, its stored key, the agent's step cap, and reaches only the provider's host", async () => {
    let sent: SessionRequest | undefined;
    const { host, runs, runtime } = await fakeHost(async (request) => ((sent = request), succeeds(request)));
    await host.run(job(), async () => null);
    expect(sent?.launch.config).toEqual({
      model: "azure/model",
      share: "disabled",
      agents: { build: { steps: 200 } },
      providers: { azure: azureBlock },
    });
    expect(sent?.launch).toMatchObject({ kind: "configured", credential: { integrationID: "azure", value: { type: "key", key: "azure-key" } } });
    expect(runs.map((run) => run.policy.allowedHosts)).toEqual([["azure.example"]]);
    expect(runs[0]?.argv).toEqual(["/node", runtime.entrypoint, "internal", "session-runner", join(sent!.state, "request.json")]);
    expect(JSON.stringify([runs[0]?.argv, runs[0]?.env])).not.toContain("azure-key");
  });

  test("a claude-agent session gets its subscription token and Claude Code, no provider settings, and reaches only Anthropic's API", async () => {
    let sent: SessionRequest | undefined;
    const claude = await fakeSessionLaunch({ providerID: "claude-agent", id: "opus", variant: "low" });
    const { host, runs } = await fakeHost(async (request) => ((sent = request), succeeds(request)), claude);
    await host.run(job(), async () => null);
    expect(sent?.launch).toEqual({
      kind: "subscription", model: { providerID: "claude-agent", id: "opus", variant: "low" },
      config: { model: "claude-agent/opus", share: "disabled", agents: { build: { steps: 200 } } },
      token: "oauth-token", executable: "/install/claude",
    });
    expect(runs.map((run) => run.policy.allowedHosts)).toEqual([["api.anthropic.com"]]);
    expect(runs[0]?.policy.allowRead).toContain("/install/claude");
    expect(JSON.stringify([runs[0]?.argv, runs[0]?.env])).not.toContain("oauth-token");
  });

  test("puts a job's bin directory first on the session's PATH", async () => {
    const { host, runs } = await fakeHost(succeeds);
    await host.run({ ...job(), bin: "tools/bin" }, async () => null);
    await host.run(job(), async () => null);
    expect(runs.map((run) => run.pathPrefix.map((path) => path.endsWith("/workspace/tools/bin")))).toEqual([[true], []]);
  });

  test("a job's stand-ins get executable launchers on its PATH after its bin, in a directory it can read but not write", async () => {
    const standIn = { name: "deploy", module: "/tools/deploy.js", config: { region: "eu" } };
    const modes: Array<number | null> = [];
    const { host, runs } = await fakeHost(async (request) => {
      const launcher = join(request.workspace, "..", "stand-ins", "deploy");
      modes.push(await stat(launcher).then(({ mode }) => mode & 0o777, () => null));
      return succeeds(request);
    });
    await host.run({ ...job(), bin: "tools/bin", standIns: [standIn] }, async () => null);
    await host.run(job(), async () => null);

    const [run, plain] = runs;
    expect(modes).toEqual([0o755, null]);
    expect(run?.pathPrefix.map((path) => path.split("/").slice(-2).join("/"))).toEqual(["tools/bin", expect.stringMatching(/^session-[^/]+\/stand-ins$/)]);
    expect(run?.policy.allowRead).toEqual(expect.arrayContaining([run?.pathPrefix[1], "/tools/deploy.js"]));
    expect(run?.policy.allowWrite.some((path) => path.endsWith("/stand-ins"))).toBe(false);
    expect(plain?.policy.allowRead.some((path) => path.endsWith("/stand-ins") || path === "/tools/deploy.js")).toBe(false);
  });

  test("a stand-in fails the session before it starts when the Node path cannot be a launcher's interpreter", async () => {
    const { host: spaced, runs } = await fakeHost(succeeds, azure, "/Users/A B/node");
    await expect(spaced.run({ ...job(), standIns: [{ name: "deploy", module: "/tools/deploy.js", config: {} }] }, async () => null)).rejects.toThrow(/without whitespace/);
    expect(runs).toEqual([]);
  });

  test("fills an upstream directory beside the workspace before the session starts, and lets the session read it, only for a job that has one", async () => {
    const seen: Array<Array<string> | null> = [];
    const { host, runs } = await fakeHost(async (request) => {
      seen.push(await readdir(join(request.workspace, "..", "upstream")).catch(() => null));
      await writeFile(join(request.state, "report.json"), JSON.stringify(report));
      return { exitCode: 0, stderr: "" };
    });
    await host.run({ ...job(), upstream: (directory) => writeFile(join(directory, "repo"), "") }, async () => null);
    await host.run(job(), async () => null);
    expect(seen).toEqual([["repo"], null]);
    expect(runs.map((run) => run.policy.allowRead.some((path) => path.endsWith("/upstream")))).toEqual([true, false]);
  });
});

const git = async () => Buffer.from("");

/** A host whose session writes `files` into its workspace and succeeds. */
const writing = async (files: Record<string, string>) =>
  (await fakeHost(async (request) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(request.workspace, path, ".."), { recursive: true });
      await writeFile(join(request.workspace, path), content);
    }
    return succeeds(request);
  })).host;

describe("runTrial", () => {
  const plan = { committed: new Map(), uncommitted: new Map() };
  const task = {
    prompt: "Deploy it.",
    stopCondition: { kind: "completion" as const },
    permissions: [],
    plan,
    timeoutMs: 10_000,
  };
  const trial = { id: "t", experimentId: "demo", variant: "baseline", index: 0 };

  test("captures a response outcome's files with the session", async () => {
    const { outcome } = await runTrial({ runner: await writing({ "calls.log": "deploy --dry-run\n" }), git }, trial, { ...task, outcome: { kind: "response", paths: ["calls.log"] }, simulationErrorPaths: ["unsimulated.log"] }, new AbortController().signal);
    expect(outcome).toMatchObject({ kind: "captured", files: { "calls.log": "deploy --dry-run\n" }, session: { response: "done" } });
  });

  test("a stand-in's simulation error makes the trial an error, not a captured outcome, that keeps the session's cost", async () => {
    const { outcome } = await runTrial({ runner: await writing({ "unsimulated.log": "kubectl delete pod\n" }), git }, trial, { ...task, outcome: { kind: "response" }, simulationErrorPaths: ["unsimulated.log"] }, new AbortController().signal);
    expect(outcome).toMatchObject({ kind: "error", costUSD: 0.25 });
    expect(outcome.kind === "error" && outcome.error.includes("kubectl delete pod")).toBe(true);
  });

  test("an outcome that holds the session's credential is an error that does not quote it", async () => {
    const { outcome } = await runTrial({ runner: await writing({ "env.txt": "AZURE_KEY=azure-key\n" }), git }, trial, { ...task, outcome: { kind: "files", paths: ["env.txt"] } }, new AbortController().signal);
    expect(outcome).toMatchObject({ kind: "error", costUSD: 0.25 });
    expect(JSON.stringify(outcome)).not.toContain("azure-key");
  });

  test("discards a captured value containing a credential that JSON would escape", async () => {
    const key = String.raw`key"with\bytes`;
    const launch = await azureLaunch(key);
    const { host } = await fakeHost(async (request) => {
      await writeFile(join(request.workspace, "out.md"), key);
      return succeeds(request);
    }, launch);
    const { outcome } = await runTrial({ runner: host, git }, trial, { ...task, outcome: { kind: "files", paths: ["out.md"] } }, new AbortController().signal);
    expect(outcome).toEqual({ kind: "error", trialId: trial.id, costUSD: 0.25, error: "the outcome holds the session's credential" });
  });

  test("a failed session whose error holds the session's credential is an error that does not quote it", async () => {
    for (const behave of [
      async () => ({ exitCode: 1, stderr: "request failed with api-key azure-key" }),
      fails("api (401): invalid api-key azure-key"),
      async (request: SessionRequest) => {
        // JSON.parse quotes the start of text that is not JSON in its error.
        await writeFile(join(request.state, "report.json"), "azure-key");
        return { exitCode: 0, stderr: "" };
      },
    ]) {
      const attempt = await runTrial({ runner: (await fakeHost(behave)).host, git }, trial, { ...task, outcome: { kind: "response" } }, new AbortController().signal);
      expect(attempt.outcome).toMatchObject({ kind: "error", error: "the session's error holds the session's credential" });
      expect(JSON.stringify(attempt)).not.toContain("azure-key");
    }
  });

  test("a session OpenCode reports as failed is a retryable error with OpenCode's reason and the session's cost", async () => {
    expect(await runTrial({ runner: (await fakeHost(fails("rate_limit (429)"))).host, git }, trial, { ...task, outcome: { kind: "response" } }, new AbortController().signal)).toEqual({
      outcome: { kind: "error", trialId: trial.id, error: "session ended failed: rate_limit (429)", costUSD: 0.25 }, retryable: true,
    });
  });

  test("a harness failure, or a session whose outcome cannot be judged, is not retryable", async () => {
    const cases: Array<[(request: SessionRequest) => Promise<SandboxRun>, OutcomeSpec]> = [
      [async () => ({ exitCode: 1, stderr: "timed out" }), { kind: "response" }],
      [async (request) => (await writeFile(join(request.state, "report.json"), "{"), { exitCode: 0, stderr: "" }), { kind: "response" }],
      [async (request) => (await symlink("/etc/hosts", join(request.workspace, "out.md")), succeeds(request)), { kind: "files", paths: ["out.md"] }],
      [async (request) => (await writeFile(join(request.workspace, "unsimulated.log"), "kubectl\n"), succeeds(request)), { kind: "response" }],
      [async (request) => (await writeFile(join(request.workspace, "env.txt"), "azure-key"), succeeds(request)), { kind: "files", paths: ["env.txt"] }],
    ];
    for (const [behave, outcome] of cases) {
      expect(await runTrial({ runner: (await fakeHost(behave)).host, git }, trial, { ...task, outcome, simulationErrorPaths: ["unsimulated.log"] }, new AbortController().signal)).toMatchObject({
        outcome: { kind: "error" }, retryable: false,
      });
    }
  });

  test("a simulation error file that holds the session's credential is a credential error that does not quote it", async () => {
    const { outcome } = await runTrial({ runner: await writing({ "unsimulated.log": "curl -H 'api-key: azure-key'\n" }), git }, trial, { ...task, outcome: { kind: "response" }, simulationErrorPaths: ["unsimulated.log"] }, new AbortController().signal);
    expect(outcome).toMatchObject({ kind: "error", error: "the outcome holds the session's credential", costUSD: 0.25 });
    expect(JSON.stringify(outcome)).not.toContain("azure-key");
  });
});
