import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { RunRecord } from "../../src/models.ts";
import type { ApiContext } from "../../src/api/index.ts";
import { fakeAgy } from "../harness/agy/fakes.ts";
import { send, withBody } from "./context.ts";

const id = "2026-12-26T120000Z-0a1b";
const fixture = { baseCommit: "a".repeat(40), changeCommit: "b".repeat(40), exclude: [], baseEdits: [] };
const execution = { prompt: "Write a note.", withheld: [], outcome: { kind: "response" }, fixture, permissions: [] };
const checks = { required: [], reported: [], precision: [], recall: [] };
const task = { execution, judgment: { checks }, experiment: { trialsPerVariant: 1, target: 1 } } as const;
const model = { providerID: "azure", id: "model", variant: "high" } as const;
const harness = { kind: "opencode", model, agent: "build" } as const;
const invocation = { started: "2026-12-26T12:00:00.000Z", budgetUSD: 1, concurrency: 1 };
const change = { description: "Change the guidance", edits: [{ kind: "modify", path: "AGENTS.md", find: "base", replace: "new" }] };
const shape = {
  status: "finished",
  run: { id, started: "2026-12-26T12:00:00.000Z", benchmark: { path: "bench.mjs" }, harness: "opencode" },
  finished: "2026-12-26T12:00:30.000Z",
  problem: "Agents write notes nobody reads.",
  environment: { runtime: { platform: "linux", node: "26.8.1" }, model },
  execution: { harness, sessionTimeoutMinutes: 30, maxStepsPerSession: 200 },
  judgment: { judgmentTimeoutMinutes: 15, judgmentsPerOutcome: 1 },
  invocations: [{ status: "finished", ...invocation, finished: "2026-12-26T12:00:30.000Z", spentUSD: 0.25, stopped: true, overBudget: false }],
  totals: { spentUSD: 0.25, stopped: true, overBudget: false },
};
const experiment = { order: "shuffled", acceptance: "higher-than-baseline-and-at-least-target" };
const record = RunRecord.parse({ ...shape, command: "pilot", experiment, tasks: { first: task, second: task } });
const compared = RunRecord.parse({
  ...shape, command: "compare", experiment, candidates: { manual: { source: "manual.json", contextChange: change } },
  tasks: { first: { ...task, experiment: { trialsPerVariant: 2, target: 1 } } },
});
const searched = RunRecord.parse({
  ...shape, command: "search", search: { maxProposals: 1, trialsPerProposal: 2, editablePaths: ["AGENTS.md"] }, tasks: { first: { execution, judgment: { checks } } },
});

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "evals-api-runs-"));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

const get = (path: string, out?: string) => send(cwd, { method: "GET", path, ...(out && { out }) });

async function artifact(path: string, value: unknown) {
  const file = join(cwd, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, typeof value === "string" ? value : JSON.stringify(value));
}

describe("inspection", () => {
  test("lists recorded runs newest first in the default runs directory, started or finished, and omits a directory without a record", async () => {
    const older = "2026-12-25T120000Z-ffff";
    const olderRun = RunRecord.parse({ ...record, status: "started", invocations: [{ status: "started", ...invocation }], run: { ...record.run, id: older, started: "2026-12-25T12:00:00.000Z" } });
    await artifact(`.evals/runs/${older}/run.json`, olderRun);
    await artifact(`.evals/runs/${id}/run.json`, record);
    await artifact(".evals/runs/2026-12-27T120000Z-0000/first/result.json", {});
    expect(await get("/api/runs")).toEqual([{ ...record.run, command: "pilot", status: "finished" }, { ...olderRun.run, command: "pilot", status: "started" }]);
  });

  test("a missing or empty runs directory lists no runs", async () => {
    expect(await get("/api/runs", "custom")).toEqual([]);
    await mkdir(join(cwd, "custom"));
    expect(await get("/api/runs", "custom")).toEqual([]);
  });

  test("a concrete path selects the recorded run in an explicit runs directory", async () => {
    await artifact(`custom=path/${id}/run.json`, record);
    expect(await get(`/api/runs/${id}`, "custom=path")).toEqual(record);
  });

  test("a comparison's result has only its recorded tasks and the holdout if present", async () => {
    await artifact(`custom/${id}/run.json`, record);
    const result = { experimentId: "first", target: 1, baseline: { trials: 1, scored: 1, passes: 1, passRate: 1, checks: { done: { required: true, kind: "recall", scored: 1, passes: 1 } } }, candidates: {} };
    await artifact(`custom/${id}/first/result.json`, result);
    const read = () => get(`/api/runs/${id}/result`, "custom");
    expect(await read()).toEqual({ kind: "comparison", tasks: { first: result }, holdout: null });
    const holdout = { tasks: ["first"], baseline: { trials: 1, passes: 1 }, candidates: {} };
    await artifact(`custom/${id}/holdout.json`, holdout);
    expect(await read()).toEqual({ kind: "comparison", tasks: { first: result }, holdout });
  });

  test("a search's result has its optimization once written and its candidate files once selected", async () => {
    await artifact(`custom/${id}/run.json`, searched);
    const read = () => get(`/api/runs/${id}/result`, "custom");
    expect(await read()).toEqual({ kind: "search", optimization: null, candidate: null });
    const optimization = { starting: { score: 0, feedback: [] }, proposals: [], rejected: [], selectedChange: change, cost: { searchUSD: 0, optimizerUSD: 0, trials: 0, optimizerCalls: 0 } };
    await artifact(`custom/${id}/optimization.json`, optimization);
    await artifact(`custom/${id}/candidate.json`, change);
    await artifact(`custom/${id}/candidate.patch`, "--- a/AGENTS.md\n");
    const run = join(cwd, "custom", id);
    expect(await read()).toEqual({ kind: "search", optimization, candidate: { json: join(run, "candidate.json"), patch: join(run, "candidate.patch") } });
    expect(await get(`/api/runs/${id}/candidate`, "custom")).toEqual({ json: join(run, "candidate.json"), patch: join(run, "candidate.patch"), contextChange: change, diff: "--- a/AGENTS.md\n" });
  });

  test("a candidate fails for a run that is not a search, or a search that selected none", async () => {
    await artifact(`custom/${id}/run.json`, record);
    await expect(get(`/api/runs/${id}/candidate`, "custom")).rejects.toThrow(`run ${id} is a pilot, not a search`);
    await artifact(`custom/${id}/run.json`, searched);
    await expect(get(`/api/runs/${id}/candidate`, "custom")).rejects.toThrow(`search run ${id} selected no candidate`);
  });

  test("reports each trial of a task as pending, errored, captured or scored", async () => {
    await artifact(`custom/${id}/run.json`, compared);
    const session = { response: "Done", end: { kind: "finished", outcome: "succeeded" }, models: [], filesRead: [], costUSD: 0, tokens: { input: 1, output: 1, reasoning: 0 } };
    const captured = (trialId: string) => ({ kind: "captured", trialId, files: {}, session });
    const report = { response: "{}", model: { ...model }, costUSD: 0, tokens: { input: 1, output: 1, reasoning: 0 } };
    const scored = { kind: "scored", blindId: "b1", checks: { done: { passed: true, reason: "done" } }, report };
    await artifact(`custom/${id}/first/outcome-first-baseline-0.json`, captured("first-baseline-0"));
    await artifact(`custom/${id}/first/judgment-first-baseline-0.json`, { blindId: "b1", judgment: scored });
    await artifact(`custom/${id}/first/outcome-first-baseline-1.json`, { kind: "error", trialId: "first-baseline-1", error: "crashed" });
    await artifact(`custom/${id}/first/outcome-first-manual-0.json`, captured("first-manual-0"));
    await artifact(`custom/${id}/first/judgment-first-manual-0.json`, { blindId: "b2", judgment: { kind: "error", blindId: "b2", error: "timed out" } });
    expect(await get(`/api/runs/${id}/tasks/first/trials`, "custom")).toEqual([
      { kind: "scored", trialId: "first-baseline-0", variant: "baseline", outcome: captured("first-baseline-0"), blindId: "b1", judgment: scored },
      { kind: "errored", trialId: "first-baseline-1", variant: "baseline", outcome: { kind: "error", trialId: "first-baseline-1", error: "crashed" } },
      { kind: "captured", trialId: "first-manual-0", variant: "manual", outcome: captured("first-manual-0") },
      { kind: "pending", trialId: "first-manual-1", variant: "manual" },
    ]);
  });

  test("trials fail for a task the run does not have, or a search run", async () => {
    await artifact(`custom/${id}/run.json`, compared);
    await expect(get(`/api/runs/${id}/tasks/other/trials`, "custom")).rejects.toThrow(/has no task other; it has first/);
    await artifact(`custom/${id}/run.json`, searched);
    await expect(get(`/api/runs/${id}/tasks/first/trials`, "custom")).rejects.toThrow(/is a search; its trials are recorded per search batch/);
  });

  test("rejects an ID that is not a run identifier", async () => {
    await expect(get("/api/runs/not-a-run-id")).rejects.toThrow(/id/);
  });

  test("rejects a linked artifact outside the selected runs directory", async () => {
    await artifact("outside.json", record);
    await mkdir(join(cwd, "custom", id), { recursive: true });
    await symlink(join(cwd, "outside.json"), join(cwd, "custom", id, "run.json"));
    await expect(get(`/api/runs/${id}`, "custom")).rejects.toThrow(/outside the runs directory/);
  });

  test("a missing recorded run fails", async () => {
    await mkdir(join(cwd, "custom"));
    await expect(get(`/api/runs/${id}`, "custom")).rejects.toThrow(/no recorded run/);
  });

  test("an invalid run artifact fails, naming it, instead of appearing in the list", async () => {
    const { environment: _, ...missing } = record;
    await artifact(`custom/${id}/run.json`, missing);
    await expect(get("/api/runs", "custom")).rejects.toThrow(/invalid artifact .*run\.json[\s\S]*environment/);
  });
});

/** The host repository: one `AGENTS.md` reading `base` in every commit. */
async function git([command]: ReadonlyArray<string>): Promise<Buffer> {
  switch (command) {
    case "ls-tree": return Buffer.from("100644 blob 1111\tAGENTS.md\0");
    case "cat-file": return Buffer.from("1111 blob 4\nbase\n");
    default: return Buffer.alloc(0);
  }
}

async function unexpected(): Promise<never> {
  throw new Error("a harness opened");
}

/** A host with a benchmark module in `cwd`, the OpenCode harness and judge in its config, and no harness that can open. */
async function runHost(): Promise<Partial<ApiContext>> {
  const authored = { problem: shape.problem, fixture, tasks: { first: { execution: { prompt: "Write a note.", withheld: [], outcome: { kind: "response" } }, judgment: { task: "Write.", materials: "", example: "", checks: [{ id: "done", question: "Done?", required: true }] }, target: 1, trialsPerVariant: 1 } } };
  await artifact("bench.mjs", `export default async () => (${JSON.stringify(authored)});`);
  return {
    loadConfig: async () => ({ harnesses: { opencode: harness }, model }),
    git: () => git,
    openRunAccess: async () => ({ openRunAccess: unexpected, openModelCaller: unexpected }),
    runEffects: async () => ({
      agy: fakeAgy().effects, openSandbox: unexpected, sessionRuntime: unexpected, optimize: unexpected,
      now: () => new Date(), random: () => 0.5, progress: { write: () => {} }, print: () => {},
    }),
  };
}

describe("starting runs", () => {
  const pilot = { benchmark: "bench.mjs", budgetUSD: 1, trials: 1 };

  test.each([
    { name: "a search run", prior: searched, body: { ...pilot, command: "pilot" }, message: /is a search; only pilots and comparisons can be resumed/ },
    { name: "a run of another command", prior: record, body: { ...pilot, command: "compare", candidates: [{ name: "manual", kind: "inline", contextChange: change }] }, message: /differs from it in the command \(it is a pilot\)/ },
  ])("resuming $name is refused before any harness opens", async ({ prior, body, message }) => {
    await artifact(`.evals/runs/${id}/run.json`, prior);
    await expect(send(cwd, withBody({ method: "POST", path: `/api/runs/${id}/resume` }, body), await runHost())).rejects.toThrow(message);
  });

  test("a compare whose candidate names a run that is not a search is refused before any harness opens", async () => {
    await artifact(`.evals/runs/${id}/run.json`, record);
    const body = { ...pilot, candidates: [{ name: "gepa", kind: "run", runId: id }] };
    await expect(send(cwd, withBody({ method: "POST", path: "/api/runs/compare" }, body), await runHost())).rejects.toThrow(`run ${id} is a pilot, not a search`);
  });
});
