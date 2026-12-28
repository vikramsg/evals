import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { captureFiles, runSession } from "../src/environment.ts";
import type { SessionHost, SessionJob, SessionLaunch } from "../src/environment.ts";
import { runTrial } from "../src/execution.ts";
import type { OutcomeSpec, SandboxPolicy, SessionReport } from "../src/models.ts";
import type { Sandbox, SandboxRun } from "../src/sandbox.ts";
import { SessionRequest } from "../src/opencode/schema.ts";
import { fakeSessionLaunch, storedKey } from "./opencode-fakes.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "evals-trial-"));
});
afterEach(async () => {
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
function fakeHost(behave: (request: SessionRequest) => Promise<SandboxRun>, launch: SessionLaunch = azure) {
  const runs: Array<{ policy: SandboxPolicy; argv: ReadonlyArray<string>; env: Record<string, string>; pathPrefix: ReadonlyArray<string> }> = [];
  const sandbox: Sandbox = {
    async run(policy, argv, env, _signal, pathPrefix = []) {
      runs.push({ policy, argv, env, pathPrefix });
      const { readFile } = await import("node:fs/promises");
      return behave(SessionRequest.parse(JSON.parse(await readFile(argv.at(-1)!, "utf8"))));
    },
    async [Symbol.asyncDispose]() {},
  };
  const host: SessionHost = { launch, maxStepsPerSession: 200, sandbox, runtime: { node: "/node", entrypoint: "/install/evals/dist/cli.js", dependencies: ["/install/node_modules"], repository: "/repo", runs: "/artifacts" }, sessionsRoot: dir };
  return { host, runs };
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
  agent: "build",
  permissions: [],
  seed: [],
  prompt: "Do it",
  stopCondition: { kind: "completion" },
  prepare,
  timeoutMs: 10_000,
  signal: new AbortController().signal,
});

describe("runSession", () => {
  test("captures before removing its directories", async () => {
    const { host } = fakeHost(async (request) => {
      await writeFile(join(request.workspace, "out.md"), "written");
      await writeFile(join(request.state, "report.json"), JSON.stringify(report));
      return { exitCode: 0, stderr: "" };
    });
    let sentConfig: unknown;
    const captured = await runSession(host, job(), async (workspace, session) => {
      sentConfig = session;
      return captureFiles(workspace, ["out.md"]);
    });
    expect(captured).toEqual({ "out.md": "written" });
    expect(sentConfig).toEqual(report);
    expect(await readdir(dir)).toEqual([]);
  });

  test("rejects and still cleans up when the runner fails or the session does not succeed", async () => {
    for (const behave of [
      async () => ({ exitCode: 1, stderr: "boom" }),
      async (request: SessionRequest) => {
        await writeFile(join(request.state, "report.json"), JSON.stringify({ ...report, end: { kind: "finished", outcome: "failed" } }));
        return { exitCode: 0, stderr: "" };
      },
    ]) {
      const { host } = fakeHost(behave);
      await expect(runSession(host, job(), async () => "captured")).rejects.toThrow();
      expect(await readdir(dir)).toEqual([]);
    }
  });

  test("a failed session's error names OpenCode's reason", async () => {
    const { host } = fakeHost(fails("rate_limit (429): Too many requests"));
    await expect(runSession(host, job(), async () => null)).rejects.toThrow("session ended failed: rate_limit (429): Too many requests");
  });

  test("captures a session the runner stopped for its stop file", async () => {
    const stopped: SessionReport = { ...report, end: { kind: "stopped", path: "sent.md" } };
    const { host } = fakeHost(async (request) => {
      await writeFile(join(request.state, "report.json"), JSON.stringify(stopped));
      return { exitCode: 0, stderr: "" };
    });
    expect(await runSession(host, { ...job(), stopCondition: { kind: "file-created", path: "sent.md" } }, async (_workspace, session) => session.end)).toEqual(stopped.end);
  });

  test("an Azure session gets the provider's config block, its stored key, the agent's step cap, and reaches only the provider's host", async () => {
    let sent: SessionRequest | undefined;
    const { host, runs } = fakeHost(async (request) => ((sent = request), succeeds(request)));
    await runSession(host, job(), async () => null);
    expect(sent?.launch.config).toEqual({
      model: "azure/model",
      share: "disabled",
      agents: { build: { steps: 200 } },
      providers: { azure: azureBlock },
    });
    expect(sent?.launch).toMatchObject({ kind: "configured", credential: { integrationID: "azure", value: { type: "key", key: "azure-key" } } });
    expect(runs.map((run) => run.policy.allowedHosts)).toEqual([["azure.example"]]);
    expect(runs[0]?.argv).toEqual(["/node", host.runtime.entrypoint, "internal", "session-runner", join(sent!.state, "request.json")]);
    expect(JSON.stringify([runs[0]?.argv, runs[0]?.env])).not.toContain("azure-key");
  });

  test("a claude-agent session gets its subscription token and Claude Code, no provider settings, and reaches only Anthropic's API", async () => {
    let sent: SessionRequest | undefined;
    const claude = await fakeSessionLaunch({ providerID: "claude-agent", id: "opus", variant: "low" });
    const { host, runs } = fakeHost(async (request) => ((sent = request), succeeds(request)), claude);
    await runSession(host, job(), async () => null);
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
    const { host, runs } = fakeHost(succeeds);
    await runSession(host, { ...job(), bin: "tools/bin" }, async () => null);
    await runSession(host, job(), async () => null);
    expect(runs.map((run) => run.pathPrefix.map((path) => path.endsWith("/workspace/tools/bin")))).toEqual([[true], []]);
  });

  test("a job's stand-ins get executable launchers on its PATH after its bin, in a directory it can read but not write", async () => {
    const standIn = { name: "deploy", module: "/tools/deploy.js", config: { region: "eu" } };
    const modes: Array<number | null> = [];
    const { host, runs } = fakeHost(async (request) => {
      const launcher = join(request.workspace, "..", "stand-ins", "deploy");
      modes.push(await stat(launcher).then(({ mode }) => mode & 0o777, () => null));
      return succeeds(request);
    });
    await runSession(host, { ...job(), bin: "tools/bin", standIns: [standIn] }, async () => null);
    await runSession(host, job(), async () => null);

    const [run, plain] = runs;
    expect(modes).toEqual([0o755, null]);
    expect(run?.pathPrefix.map((path) => path.split("/").slice(-2).join("/"))).toEqual(["tools/bin", expect.stringMatching(/^session-[^/]+\/stand-ins$/)]);
    expect(run?.policy.allowRead).toEqual(expect.arrayContaining([run?.pathPrefix[1], "/tools/deploy.js"]));
    expect(run?.policy.allowWrite.some((path) => path.endsWith("/stand-ins"))).toBe(false);
    expect(plain?.policy.allowRead.some((path) => path.endsWith("/stand-ins") || path === "/tools/deploy.js")).toBe(false);
  });

  test("a stand-in fails the session before it starts when the Node path cannot be a launcher's interpreter", async () => {
    const { host, runs } = fakeHost(succeeds);
    const spaced = { ...host, runtime: { ...host.runtime, node: "/Users/A B/node" } };
    await expect(runSession(spaced, { ...job(), standIns: [{ name: "deploy", module: "/tools/deploy.js", config: {} }] }, async () => null)).rejects.toThrow(/without whitespace/);
    expect(runs).toEqual([]);
  });

  test("fills an upstream directory beside the workspace before the session starts, and lets the session read it, only for a job that has one", async () => {
    const seen: Array<Array<string> | null> = [];
    const { host, runs } = fakeHost(async (request) => {
      seen.push(await readdir(join(request.workspace, "..", "upstream")).catch(() => null));
      await writeFile(join(request.state, "report.json"), JSON.stringify(report));
      return { exitCode: 0, stderr: "" };
    });
    await runSession(host, { ...job(), upstream: (directory) => writeFile(join(directory, "repo"), "") }, async () => null);
    await runSession(host, job(), async () => null);
    expect(seen).toEqual([["repo"], null]);
    expect(runs.map((run) => run.policy.allowRead.some((path) => path.endsWith("/upstream")))).toEqual([true, false]);
  });
});

const git = async () => Buffer.from("");

/** A host whose session writes `files` into its workspace and succeeds. */
const writing = (files: Record<string, string>) =>
  fakeHost(async (request) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(request.workspace, path, ".."), { recursive: true });
      await writeFile(join(request.workspace, path), content);
    }
    return succeeds(request);
  }).host;

describe("runTrial", () => {
  const plan = { committed: new Map(), uncommitted: new Map() };
  const task = {
    prompt: "Deploy it.",
    stopCondition: { kind: "completion" as const },
    harness: { agent: "build", permissions: [] },
    plan,
    timeoutMs: 10_000,
  };
  const trial = { id: "t", experimentId: "demo", variant: "baseline", index: 0 };

  test("captures a response outcome's files with the session", async () => {
    const outcome = await runTrial(writing({ "calls.log": "deploy --dry-run\n" }), git, trial, { ...task, outcome: { kind: "response", paths: ["calls.log"] }, simulationErrorPaths: ["unsimulated.log"] }, new AbortController().signal);
    expect(outcome).toMatchObject({ kind: "captured", files: { "calls.log": "deploy --dry-run\n" }, session: { response: "done" } });
  });

  test("a stand-in's simulation error makes the trial an error, not a captured outcome, that keeps the session's cost", async () => {
    const outcome = await runTrial(writing({ "unsimulated.log": "kubectl delete pod\n" }), git, trial, { ...task, outcome: { kind: "response" }, simulationErrorPaths: ["unsimulated.log"] }, new AbortController().signal);
    expect(outcome).toMatchObject({ kind: "error", costUSD: 0.25 });
    expect(outcome.kind === "error" && outcome.error.includes("kubectl delete pod")).toBe(true);
  });

  test("an outcome that holds the session's credential is an error that does not quote it", async () => {
    const outcome = await runTrial(writing({ "env.txt": "AZURE_KEY=azure-key\n" }), git, trial, { ...task, outcome: { kind: "files", paths: ["env.txt"] } }, new AbortController().signal);
    expect(outcome).toMatchObject({ kind: "error", costUSD: 0.25 });
    expect(JSON.stringify(outcome)).not.toContain("azure-key");
  });

  test("discards a captured value containing a credential that JSON would escape", async () => {
    const key = String.raw`key"with\bytes`;
    const launch = await azureLaunch(key);
    const { host } = fakeHost(async (request) => {
      await writeFile(join(request.workspace, "out.md"), key);
      return succeeds(request);
    }, launch);
    const outcome = await runTrial(host, git, trial, { ...task, outcome: { kind: "files", paths: ["out.md"] } }, new AbortController().signal);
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
      const retried: Array<string> = [];
      const outcome = await runTrial(fakeHost(behave).host, git, trial, { ...task, outcome: { kind: "response" } }, new AbortController().signal, {
        admit: () => true, onRetry: (error) => retried.push(error),
      });
      expect(outcome).toMatchObject({ kind: "error", error: "the session's error holds the session's credential" });
      expect(JSON.stringify([outcome, retried])).not.toContain("azure-key");
      expect(retried).toHaveLength(1);
    }
  });

  test("runs a failed session once more in a fresh workspace, and gives up with the last error when that fails too", async () => {
    for (const [secondSucceeds, expected] of [[true, { kind: "captured" }], [false, { kind: "error", error: "session ended failed: attempt 2" }]] as const) {
      const workspaces: Array<string> = [];
      const { host, runs } = fakeHost(async (request) => {
        workspaces.push(request.workspace);
        return workspaces.length === 2 && secondSucceeds ? succeeds(request) : fails(`attempt ${workspaces.length}`)(request);
      });
      expect(await runTrial(host, git, trial, { ...task, outcome: { kind: "response" } }, new AbortController().signal)).toMatchObject(expected);
      expect(runs).toHaveLength(2);
      expect(new Set(workspaces).size).toBe(2);
    }
  });

  test("does not run a session again once the run is stopped, or when the session succeeded but its outcome is an error", async () => {
    const stopped = new AbortController();
    stopped.abort();
    const cases: Array<[(request: SessionRequest) => Promise<SandboxRun>, OutcomeSpec, AbortSignal]> = [
      [fails("rate_limit"), { kind: "response" }, stopped.signal],
      [async (request) => (await writeFile(join(request.workspace, "unsimulated.log"), "kubectl\n"), succeeds(request)), { kind: "response" }, new AbortController().signal],
      [async (request) => (await writeFile(join(request.workspace, "env.txt"), "azure-key"), succeeds(request)), { kind: "files", paths: ["env.txt"] }, new AbortController().signal],
    ];
    for (const [behave, outcome, signal] of cases) {
      const { host, runs } = fakeHost(behave);
      expect(await runTrial(host, git, trial, { ...task, outcome, simulationErrorPaths: ["unsimulated.log"] }, signal)).toMatchObject({ kind: "error" });
      expect(runs).toHaveLength(1);
    }
  });

  test("a simulation error file that holds the session's credential is a credential error that does not quote it", async () => {
    const outcome = await runTrial(writing({ "unsimulated.log": "curl -H 'api-key: azure-key'\n" }), git, trial, { ...task, outcome: { kind: "response" }, simulationErrorPaths: ["unsimulated.log"] }, new AbortController().signal);
    expect(outcome).toMatchObject({ kind: "error", error: "the outcome holds the session's credential", costUSD: 0.25 });
    expect(JSON.stringify(outcome)).not.toContain("azure-key");
  });
});
