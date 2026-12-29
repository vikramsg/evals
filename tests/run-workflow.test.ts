import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { z } from "zod";
import { ExperimentResult, RunRecord } from "../src/models.ts";
import type { ContextChange, ContextOptimization, ContextScore, DefinitionInput, Model, OptimizationResult, Task, TrialFeedback } from "../src/models.ts";
import { SessionRequest } from "../src/opencode/schema.ts";
import type { AgyEffects } from "../src/agy/session.ts";
import { openModelCaller, openRunAccess } from "../src/opencode/host.ts";
import { run } from "../src/run.ts";
import type { RunEffects, RunOptions } from "../src/run.ts";
import { evaluateSearchBatch } from "../src/search.ts";
import { fakeAgy } from "./agy-fake.ts";
import { fakeEffects, storedKey } from "./opencode-fakes.ts";

const date = "2026-12-27T12:00:00.000Z";
const id = "2026-12-27T120000Z";
const fixture = { baseCommit: "a".repeat(40), changeCommit: "b".repeat(40), exclude: [], baseEdits: [] };
const model = { providerID: "azure", id: "model", variant: "low" } as const;
const change: ContextChange = { description: "Change the guidance", edits: [{ kind: "modify", path: "AGENTS.md", find: "base", replace: "new" }] };
const optimization: ContextOptimization = { editablePaths: ["AGENTS.md"], trialsPerProposal: 2, maxProposals: 1 };
const task: Task = {
  execution: { prompt: "Do it", withheld: [], outcome: { kind: "response" }, candidates: { manual: { contextChange: change } } },
  judgment: { task: "Do it", materials: "", example: "", checks: [{ id: "done", kind: "recall", question: "Is it done?", required: true }] },
  experiment: { trialsPerVariant: 1, target: 1 },
};

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "evals-workflow-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function definition(tasks: DefinitionInput["tasks"]): DefinitionInput {
  return { tasks, problem: "Agents leave tasks undone.", environment: { model }, execution: { fixture, harness: { kind: "opencode", model, agent: "build", permissions: [] } }, judgment: {} };
}

function optimized(selectedChange: ContextChange | null): OptimizationResult {
  return {
    starting: { score: 0, feedback: [] }, proposals: [], rejected: [], selectedChange,
    cost: { searchUSD: 0, optimizerUSD: 0, trials: 0, optimizerCalls: 0 },
  };
}

const noChange = async () => optimized(null);

type Session = number | { costUSD: number; error: string };
const overloaded = (costUSD: number): Session => ({ costUSD, error: "api (529): upstream overloaded" });

async function fakeRun(
  label: string,
  authored: DefinitionInput,
  optimize: RunEffects["optimize"],
  /** The session's cost, or its cost and OpenCode's error for a session that ends failed. */
  onSession: (request: SessionRequest, signal: AbortSignal, count: number) => Session | Promise<Session> = () => 0,
  agy: AgyEffects = fakeAgy().effects,
) {
  const file = join(root, `${label}.mjs`);
  await writeFile(file, `export default async () => (${JSON.stringify(authored)});`);
  const runsDir = join(root, label);
  const out = join(runsDir, id);
  const seen = {
    signals: [] as Array<AbortSignal>, removed: false, disposed: false, interrupt: () => {}, credentialsRead: [] as Array<string>, logged: [] as Array<string>,
    sandboxes: 0, opened: [] as Array<string>,
  };
  const effects: RunEffects = {
    agy,
    now: () => new Date(date),
    random: () => 0.99,
    optimize,
    print: () => {},
    progress: { write: (line) => void seen.logged.push(z.object({ msg: z.string() }).parse(JSON.parse(line)).msg) },
    onInterrupt: (interrupt) => {
      seen.interrupt = interrupt;
      return () => { seen.removed = true; };
    },
    sessionRuntime: async (entrypoint, repository, runs) => ({ node: "/node", entrypoint, repository, runs, dependencies: [] }),
    openSandbox: async () => (seen.sandboxes += 1, {
      async run(_policy, { argv }, signal) {
        const request = SessionRequest.parse(JSON.parse(await readFile(argv.at(-1) ?? "", "utf8")));
        seen.signals.push(signal);
        const session = await onSession(request, signal, seen.signals.length);
        const { costUSD, end } = typeof session === "number"
          ? { costUSD: session, end: { kind: "finished", outcome: "succeeded" } }
          : { costUSD: session.costUSD, end: { kind: "finished", outcome: "failed", error: session.error } };
        await writeFile(join(request.state, "report.json"), JSON.stringify({
          response: "Done", end, models: [], filesRead: [], costUSD,
          tokens: { input: 1, output: 1, reasoning: 0 },
        }));
        return { exitCode: 0, stderr: "" };
      },
      async [Symbol.asyncDispose]() { seen.disposed = true; },
    }),
  };
  const options: RunOptions = {
    repository: root, runsDir, definition: file, budgetUSD: 1, candidates: { kind: "all" },
    git: async ([command]) => {
      switch (command) {
        case "ls-tree": return Buffer.from("100644 blob 1111\tAGENTS.md\0");
        case "cat-file": return Buffer.from("1111 blob 4\nbase\n");
        default: return Buffer.alloc(0);
      }
    },
  };
  // OpenCode lists only the judge model and stores only an Azure key.
  const opencode = (judgeModel: Model) => {
    const fake = fakeEffects({
      models: [judgeModel],
      providers: { azure: { settings: { baseURL: "https://model.invalid/v1" } } },
      generate: async () => ({ text: '{"checks":{"done":{"passed":true,"reason":"done"}}}', cost: 0 }),
    }, { azure: JSON.stringify([storedKey("azure", "session-key")]) });
    seen.credentialsRead = fake.reads;
    return fake.effects;
  };
  return {
    out, seen,
    start: (overrides: Partial<RunOptions> = {}) => run({ ...options, ...overrides }, {
      openRunAccess: (judgeModel, sessionModel) => (seen.opened.push("run access"), openRunAccess(judgeModel, sessionModel, opencode(judgeModel))),
      openModelCaller: (judgeModel) => (seen.opened.push("model caller"), openModelCaller(judgeModel, opencode(judgeModel))),
    }, "/evals/cli.js", effects),
    record: async () => RunRecord.parse(JSON.parse(await readFile(join(out, "run.json"), "utf8"))),
    result: async (task: string) => ExperimentResult.parse(JSON.parse(await readFile(join(out, task, "result.json"), "utf8"))),
  };
}

test("a mismatched holdout consumer stops shared search before spend and still finalizes the run", async () => {
  const consumer = { ...task, execution: { ...task.execution, candidates: { chosen: { search: "definition" as const } } } };
  const different = { ...consumer, execution: { ...consumer.execution, fixture: { ...fixture, baseEdits: change.edits } } };
  const work = await fakeRun("mismatch", {
    ...definition({ study: consumer, holdout: different }), search: { tasks: ["study"], optimization }, holdout: ["holdout"],
  }, async () => { throw new Error("optimizer called"); });
  await expect(work.start()).rejects.toThrow(/editable files must start the same/);
  expect(work.seen).toMatchObject({ signals: [], removed: true, disposed: true });
  expect((await work.record()).totals.spentUSD).toBe(0);
  await expect(access(join(work.out, "holdout", "result.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("shared and local optimizations are frozen before any comparison uses their changes", async () => {
  const searcher = { ...task, execution: { ...task.execution, candidates: { chosen: { search: "definition" as const }, local: { optimization } } } };
  let checked = 0;
  const work = await fakeRun("frozen", {
    ...definition({ study: searcher }), search: { tasks: ["study"], optimization },
  }, async () => optimized(change), async () => {
    for (const file of ["shared-search/optimization.json", "study/local/optimization.json"]) {
      expect(JSON.parse(await readFile(join(work.out, file), "utf8"))).toMatchObject({ selectedChange: change });
    }
    checked += 1;
    return 0;
  });
  await work.start();
  expect(checked).toBe(3);
  expect(Object.keys((await work.result("study")).candidates)).toEqual(["chosen", "local"]);
});

test("a claude-agent session needs no OpenCode claude-agent sign-in", async () => {
  const input = definition({ study: task });
  const claude = { kind: "opencode" as const, model: { providerID: "claude-agent", id: "opus", variant: "medium" }, agent: "build", permissions: [] };
  const work = await fakeRun("claude-session", { ...input, execution: { ...input.execution, harness: claude } }, noChange);
  await work.start();
  expect(work.seen.credentialsRead).toEqual(["azure"]);
  expect((await work.result("study")).candidates.manual).toBeDefined();
});

test("a baseline-only run still runs trials when an unselected search would skip the entire comparison", async () => {
  const searcher = { ...task, execution: { ...task.execution, candidates: { local: { optimization } } } };
  const input = definition({ study: searcher });
  const skipped = await fakeRun("skipped", input, noChange);
  const baseline = await fakeRun("baseline", input, noChange);

  await skipped.start();
  await baseline.start({ candidates: { kind: "baseline-only" } });
  expect(skipped.seen.signals).toHaveLength(0);
  expect((await skipped.result("study")).candidates.local?.decision).toBe("not-accepted");
  expect(baseline.seen.signals).toHaveLength(1);
  expect((await baseline.result("study")).candidates).toEqual({});
});

test("spending the budget stops new work without aborting sessions already started", async () => {
  const secondStarted = Promise.withResolvers<void>();
  const work = await fakeRun("budget", definition({ study: task }), async () => optimized(null), async (_request, _signal, count) => {
    if (count === 2) {
      secondStarted.resolve();
    }
    await secondStarted.promise;
    return 2;
  });
  await work.start({ concurrency: 2, trials: 3, candidates: { kind: "baseline-only" } });
  expect(work.seen.signals.map((signal) => signal.aborted)).toEqual([false, false]);
  expect((await work.record()).totals).toMatchObject({ spentUSD: 4, overBudget: true, stopped: false });
});

test("a session OpenCode reports as failed runs once more, both sessions' costs are spent, and the trial is judged when the second succeeds", async () => {
  const work = await fakeRun("retry", definition({ study: task }), noChange, (_request, _signal, count) => (count === 1 ? overloaded(0.25) : 0.5));
  await work.start({ concurrency: 1, candidates: { kind: "baseline-only" } });
  expect(work.seen.signals).toHaveLength(2);
  expect(work.seen.logged).toContain("trial retrying");
  expect((await work.result("study")).baseline).toMatchObject({ trials: 1, scored: 1 });
  expect((await work.record()).totals.spentUSD).toBe(0.75);
});

/** Scores the starting context on one study trial and reports that score's cost as the search's, as the optimizer does. */
const scoreStarting: RunEffects["optimize"] = async (_optimization, _search, _contexts, deps) => {
  const score = await deps.evaluate(null, [{ task: "study", slot: 0 }]);
  return { ...optimized(null), cost: { searchUSD: score.costUSD, optimizerUSD: 0, trials: 1, optimizerCalls: 0 } };
};

test("a retried search trial's search cost includes its failed session, as the run's spending does", async () => {
  const searcher = { ...task, execution: { ...task.execution, candidates: { local: { optimization } } } };
  const work = await fakeRun("retry-search", definition({ study: searcher }), scoreStarting, (_request, _signal, count) => (count === 1 ? overloaded(0.25) : 0.5));
  await work.start();
  expect(work.seen.signals).toHaveLength(2);
  expect((await work.record()).totals).toMatchObject({ spentUSD: 0.75, searches: { "study/local": { searchUSD: 0.75 } } });
});

test("a failed session whose own cost spends the budget does not run again, and its cost is spent once", async () => {
  const work = await fakeRun("retry-budget", definition({ study: task }), noChange, () => overloaded(2));
  await work.start({ concurrency: 1, candidates: { kind: "baseline-only" } });
  expect(work.seen.signals).toHaveLength(1);
  expect(work.seen.logged).not.toContain("trial retrying");
  expect((await work.record()).totals.spentUSD).toBe(2);
});

test("a session that fails after SIGINT does not run again", async () => {
  const work = await fakeRun("retry-interrupt", definition({ study: task }), noChange, () => {
    work.seen.interrupt();
    return overloaded(0);
  });
  await work.start({ concurrency: 1, candidates: { kind: "baseline-only" } });
  expect(work.seen.signals).toHaveLength(1);
  expect(work.seen.logged).not.toContain("trial retrying");
});

test("SIGINT cancels active work without running it again, cleans up the session and records a stopped run", async () => {
  let sessionRoot = "";
  const work = await fakeRun("interrupt", definition({ study: task }), async () => optimized(null), (request, signal) => {
    sessionRoot = dirname(dirname(request.state));
    work.seen.interrupt();
    signal.throwIfAborted();
    return 0;
  });
  await work.start({ concurrency: 1 });
  expect(work.seen.signals.map((signal) => signal.aborted)).toEqual([true]);
  expect(work.seen).toMatchObject({ removed: true, disposed: true });
  expect((await work.record()).totals.stopped).toBe(true);
  await expect(access(sessionRoot)).rejects.toMatchObject({ code: "ENOENT" });
});

const feedback = (task: string, slot: number): TrialFeedback => ({
  trialId: `${task}-${slot}`, passed: true, score: 1, response: "", reasons: [],
});
const searchTasks = ["a", "b", "c"].map((id) => ({ task: { id } }));

test("search batch feedback follows the input example order, not the task execution order", async () => {
  const order: Array<string> = [];
  const scored = await evaluateSearchBatch(searchTasks, [{ task: "b", slot: 3 }, { task: "a", slot: 2 }, { task: "b", slot: 1 }], async ({ task }, slots) => {
    order.push(task.id);
    return { kind: "scored", feedback: slots.map((slot) => feedback(task.id, slot)), costUSD: 1 };
  });
  expect(order).toEqual(["a", "b"]);
  expect(scored).toEqual({ kind: "scored", feedback: [feedback("b", 3), feedback("a", 2), feedback("b", 1)], costUSD: 2 });
});

test("an incomplete search batch preserves incurred cost and never starts later tasks", async () => {
  const order: Array<string> = [];
  const scored = await evaluateSearchBatch(searchTasks, ["c", "b", "a"].map((task) => ({ task, slot: 0 })), async ({ task }): Promise<ContextScore> => {
    order.push(task.id);
    return task.id === "b" ? { kind: "incomplete", costUSD: 2, errors: ["failed"] } : { kind: "scored", costUSD: 1, feedback: [feedback(task.id, 0)] };
  });
  expect(order).toEqual(["a", "b"]);
  expect(scored).toEqual({ kind: "incomplete", errors: ["failed"], costUSD: 3 });
});

test("an agy run judges on the environment's model alone and runs its sessions in agy, outside the sandbox", async () => {
  const input = definition({ study: task });
  const agy = fakeAgy();
  const harness = { kind: "agy" as const, model: "gemini-4-neon-high", permissions: [] };
  const work = await fakeRun("agy", { ...input, execution: { ...input.execution, harness } }, noChange, () => 0, agy.effects);
  await work.start({ candidates: { kind: "baseline-only" } });
  expect(work.seen).toMatchObject({ opened: ["model caller"], sandboxes: 0, signals: [] });
  expect(agy.starts).toHaveLength(1);
  expect((await work.result("study")).baseline).toMatchObject({ trials: 1, scored: 1, passes: 1 });
  const record = await work.record();
  expect(record.execution.harness).toEqual(harness);
  expect(record.experiment.orchestration.concurrency).toBe(2);
});
