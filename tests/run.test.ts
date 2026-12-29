import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { ExperimentResult, RunRecord } from "../src/models.ts";
import type { ContextChange, ContextOptimization, ContextScore, DefinitionInput, Model, OptimizationResult, Task } from "../src/models.ts";
import { SessionRequest } from "../src/opencode/schema.ts";
import type { AgyEffects } from "../src/agy/session.ts";
import { openModelCaller, openRunAccess } from "../src/opencode/host.ts";
import { run } from "../src/run.ts";
import type { RunEffects, RunOptions } from "../src/run.ts";
import { fakeAgy } from "./agy/fakes.ts";
import { fakeEffects, storedKey } from "./opencode/fakes.ts";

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
    sandboxes: 0, opened: [] as Array<string>, firstPrint: Promise.withResolvers<string>(),
  };
  const effects: RunEffects = {
    agy,
    now: () => new Date(date),
    random: () => 0.99,
    optimize,
    print: (line) => seen.firstPrint.resolve(line),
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

/** A search task whose only candidate takes the definition's search. */
const searchConsumer = (id: string): Task => ({ ...task, execution: { ...task.execution, prompt: `Do ${id}.`, candidates: { chosen: { search: "definition" } } } });
/** A run of three search tasks, whose definition's search runs on all three. */
const searchingThree = (optimize: RunEffects["optimize"], onSession?: Parameters<typeof fakeRun>[3]) =>
  fakeRun("search-batch", { ...definition({ a: searchConsumer("a"), b: searchConsumer("b"), c: searchConsumer("c") }), search: { tasks: ["a", "b", "c"], optimization } }, optimize, onSession);

/** An optimizer that scores the starting context on `examples` once, keeping the score, and selects no change. */
function scoringOnce(examples: Parameters<Parameters<RunEffects["optimize"]>[3]["evaluate"]>[1]) {
  const scores: Array<ContextScore> = [];
  const optimize: RunEffects["optimize"] = async (_optimization, _search, _contexts, deps) => {
    scores.push(await deps.evaluate(null, examples));
    return optimized(null);
  };
  return { optimize, scores };
}

test("search batch feedback follows the input example order, not the task execution order", async () => {
  const order: Array<string> = [];
  const scoring = scoringOnce([{ task: "b", slot: 3 }, { task: "a", slot: 2 }, { task: "b", slot: 1 }]);
  const work = await searchingThree(scoring.optimize, (request) => (order.push(request.prompt), 1));
  await work.start({ concurrency: 1, budgetUSD: 10 });
  expect(order).toEqual(["Do a.", "Do b.", "Do b."]);
  expect(scoring.scores).toMatchObject([{ kind: "scored", costUSD: 3 }]);
  const [score] = scoring.scores;
  expect(score?.kind === "scored" && score.feedback.map(({ trialId }) => trialId)).toEqual(["b-search-starting-3", "a-search-starting-2", "b-search-starting-1"]);
});

test("an incomplete search batch preserves incurred cost and never starts later tasks", async () => {
  const order: Array<string> = [];
  const scoring = scoringOnce(["c", "b", "a"].map((id) => ({ task: id, slot: 0 })));
  const work = await searchingThree(scoring.optimize, (request) => (order.push(request.prompt), request.prompt === "Do b." ? overloaded(2) : 1));
  await work.start({ concurrency: 1, budgetUSD: 10 });
  expect(order).toEqual(["Do a.", "Do b.", "Do b."]);
  expect(scoring.scores).toMatchObject([{ kind: "incomplete", costUSD: 5 }]);
});

test("search tasks of one batch run their trials at the same time, sharing the run's session slots", async () => {
  const allStarted = Promise.withResolvers<void>();
  const scoring = scoringOnce(["c", "a", "b"].map((id) => ({ task: id, slot: 0 })));
  const work = await searchingThree(scoring.optimize, async (_request, _signal, count) => {
    if (count === 3) {
      allStarted.resolve();
    }
    await allStarted.promise;
    return 1;
  });
  await work.start({ concurrency: 3, budgetUSD: 10 });
  const [score] = scoring.scores;
  expect(score).toMatchObject({ kind: "scored", costUSD: 3 });
  expect(score?.kind === "scored" && score.feedback.map(({ trialId }) => trialId)).toEqual(["c-search-starting-0", "a-search-starting-0", "b-search-starting-0"]);
});

test("tasks share the run's session slots, and a task records and prints its result while another task's session still runs", async () => {
  const seenBySlow: Array<unknown> = [];
  const work = await fakeRun("pooled", definition({ slow: { ...task, execution: { ...task.execution, prompt: "Do slow." } }, fast: task }), noChange, async (request) => {
    if (request.prompt === "Do slow.") {
      // The slow session ends only once the fast task has printed its result.
      seenBySlow.push(JSON.parse(await work.seen.firstPrint.promise), await work.result("fast"), await readFile(join(work.out, "fast", "assignment.json"), "utf8"));
    }
    return 0;
  });
  await work.start({ concurrency: 2, candidates: { kind: "baseline-only" } });
  expect(work.seen.signals).toHaveLength(2);
  expect(seenBySlow).toMatchObject([{ experimentId: "fast" }, { experimentId: "fast", baseline: { trials: 1, scored: 1 } }, expect.stringContaining("blindIds")]);
  expect((await work.result("slow")).baseline).toMatchObject({ trials: 1, scored: 1 });
});

test("a task that fails stops other tasks' queued trials from starting, and their running sessions finish before the run rejects", async () => {
  const sessionStarted = Promise.withResolvers<void>();
  const sessionMayEnd = Promise.withResolvers<void>();
  const failing = { ...task, execution: { ...task.execution, prompt: "Do failing.", candidates: { local: { optimization } } } };
  const work = await fakeRun("task-fails", definition({ busy: task, failing }), async () => {
    await sessionStarted.promise;
    // The session ends only after the failure has reached the run's pools.
    setImmediate(() => sessionMayEnd.resolve());
    throw new Error("search failed");
  }, async () => {
    sessionStarted.resolve();
    await sessionMayEnd.promise;
    return 0;
  });
  await expect(work.start({ concurrency: 1 })).rejects.toThrow("search failed");
  // The busy task's baseline and candidate trials share one slot: only the first started, and its outcome was recorded.
  expect(work.seen.signals).toHaveLength(1);
  expect((await readdir(join(work.out, "busy"))).filter((name) => name.startsWith("outcome-"))).toHaveLength(1);
  expect((await work.record()).totals.stopped).toBe(false);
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
  expect(record.experiment.orchestration.concurrency).toBe(3);
});

/** A task with a given and an optimized candidate, three trials, and checks of each kind. */
const twoCandidates = (id: string): Task => ({
  execution: { prompt: `Do ${id}.`, withheld: [], outcome: { kind: "response" }, candidates: { manual: { contextChange: change }, gepa: { optimization } } },
  judgment: {
    task: "Grade it.",
    materials: `materials of ${id}`,
    checks: [
      { id: "done", question: "Is it done?", required: true, kind: "recall" },
      { id: "short", question: "Is it short?", required: false, kind: "precision" },
      { id: "kind", question: "Is it kind?", required: false },
    ],
    example: `example of ${id}`,
  },
  experiment: { trialsPerVariant: 3, target: 2 / 3 },
});
const twoTasks = definition({ writing: twoCandidates("writing"), review: twoCandidates("review") });
/** `authored` running its sessions on `harness`. */
const onHarness = (authored: DefinitionInput, harness: DefinitionInput["execution"]["harness"]): DefinitionInput => ({ ...authored, execution: { ...authored.execution, harness } });
const agyHarness = { kind: "agy" as const, model: "gemini-4-neon-high", permissions: [] };

/** The concurrency a baseline-only run of `authored` records, checking that it records the harness. */
async function recordedConcurrency(label: string, authored: DefinitionInput, overrides: Partial<RunOptions> = {}) {
  const work = await fakeRun(label, authored, noChange);
  await work.start({ candidates: { kind: "baseline-only" }, ...overrides });
  const record = await work.record();
  expect(record.execution).toMatchObject({ harness: authored.execution.harness, sessionTimeoutMinutes: 30 });
  return record.experiment.orchestration.concurrency;
}

describe("run selection and record", () => {
  test("runs and records only the selected task, with the trials override, its checks and no judge materials", async () => {
    const work = await fakeRun("only", twoTasks, noChange);
    await work.start({ only: "review", trials: 1, candidates: { kind: "baseline-only" } });
    const record = await work.record();
    expect(record.run.id).toBe(id);
    expect(Object.keys(record.tasks)).toEqual(["review"]);
    expect(record.tasks.review?.experiment.trialsPerVariant).toBe(1);
    expect(record.tasks.review?.judgment.checks).toEqual({ required: ["done"], reported: ["short", "kind"], precision: ["short"], recall: ["done"] });
    expect(JSON.stringify(record)).not.toMatch(/materials of|example of/);
    expect((await work.result("review")).baseline.trials).toBe(1);
    await expect(access(join(work.out, "writing"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("records the definition's problem statement, and every task with its own trials when none is selected", async () => {
    const work = await fakeRun("all", twoTasks, noChange);
    await work.start({ candidates: { kind: "baseline-only" } });
    const record = await work.record();
    expect(record.problem).toBe(twoTasks.problem);
    expect(Object.values(record.tasks).map((selected) => selected.experiment.trialsPerVariant)).toEqual([3, 3]);
  });

  test("refuses an unknown task, naming the definition's tasks", async () => {
    await expect((await fakeRun("missing", twoTasks, noChange)).start({ only: "missing" })).rejects.toThrow(/writing, review/);
  });

  test("runs and records only the named candidates, none for a baseline-only run, and refuses a name no task has", async () => {
    const named = await fakeRun("named", twoTasks, noChange);
    await named.start({ candidates: { kind: "named", names: ["manual"] } });
    expect(Object.values((await named.record()).tasks).map((selected) => Object.keys(selected.execution.candidates))).toEqual([["manual"], ["manual"]]);
    expect(Object.keys((await named.result("review")).candidates)).toEqual(["manual"]);
    const baseline = await fakeRun("baseline-only", twoTasks, noChange);
    await baseline.start({ candidates: { kind: "baseline-only" } });
    expect(Object.values((await baseline.record()).tasks).map((selected) => selected.execution.candidates)).toEqual([{}, {}]);
    await expect((await fakeRun("other", twoTasks, noChange)).start({ candidates: { kind: "named", names: ["other"] } })).rejects.toThrow(/none of the candidates other/);
  });

  test("records the harness, and runs sessions four at a time on a Claude subscription, three on agy by default, else six", async () => {
    const claude = { kind: "opencode" as const, model: { providerID: "claude-agent", id: "opus", variant: "medium" }, agent: "build", permissions: [] };
    expect(await recordedConcurrency("azure", twoTasks)).toBe(6);
    expect(await recordedConcurrency("claude", onHarness(twoTasks, claude))).toBe(4);
    expect(await recordedConcurrency("agy-default", onHarness(twoTasks, agyHarness))).toBe(3);
    expect(await recordedConcurrency("override", twoTasks, { concurrency: 1 })).toBe(1);
  });

  test("refuses to run a seeded task on agy, before any session", async () => {
    const seed = [{ role: "user" as const, text: "Hi" }, { role: "assistant" as const, text: "Hello" }];
    const review = twoCandidates("review");
    const seeded = definition({ writing: twoCandidates("writing"), review: { ...review, execution: { ...review.execution, seed } } });
    const refused = await fakeRun("seeded-agy", onHarness(seeded, agyHarness), noChange);
    await expect(refused.start()).rejects.toThrow(/agy harness cannot continue a seeded conversation, which review need/);
    expect(refused.seen.opened).toEqual([]);
    const writing = await fakeRun("seeded-agy-writing", onHarness(seeded, agyHarness), noChange);
    await writing.start({ only: "writing", candidates: { kind: "baseline-only" } });
    expect(Object.keys((await writing.record()).tasks)).toEqual(["writing"]);
    const opencode = await fakeRun("seeded-opencode", seeded, noChange);
    await opencode.start({ candidates: { kind: "baseline-only" } });
    expect(Object.keys((await opencode.record()).tasks)).toEqual(["writing", "review"]);
  });
});

/** A task whose optimized candidate takes the definition's search. */
const sharedTask = (id: string): Task => ({ ...twoCandidates(id), execution: { prompt: `Do ${id}.`, withheld: [], outcome: { kind: "response" }, candidates: { gepa: { search: "definition" }, manual: { contextChange: change } } } });

describe("run with a definition search", () => {
  const searching: DefinitionInput = {
    ...definition({ a: sharedTask("a"), b: sharedTask("b"), c: sharedTask("c") }),
    search: { tasks: ["a", "b"], optimization: { ...optimization, trialsPerProposal: 1 } },
    holdout: ["c"],
  };
  /** The search and holdout a run of `searching` records with `overrides`. */
  const recorded = async (label: string, overrides: Partial<RunOptions>) => {
    const work = await fakeRun(label, searching, noChange);
    await work.start({ budgetUSD: 10, ...overrides });
    const { search, holdout } = (await work.record()).experiment;
    return { search, holdout };
  };

  test("records the search and the holdout, and refuses one task whose candidates need the search", async () => {
    expect(await recorded("search", {})).toEqual({ search: searching.search, holdout: ["c"] });
    await expect((await fakeRun("search-c", searching, noChange)).start({ only: "c" })).rejects.toThrow(/needs the definition's search, which runs on a, b/);
  });

  test("runs one task whose selected candidates need no search, and records the holdout only when all its tasks run", async () => {
    expect(await recorded("one-manual", { only: "a", candidates: { kind: "named", names: ["manual"] } })).toEqual({ search: undefined, holdout: undefined });
    expect(await recorded("one-baseline", { only: "a", candidates: { kind: "baseline-only" } })).toEqual({ search: undefined, holdout: undefined });
    expect((await recorded("holdout-baseline", { only: "c", candidates: { kind: "baseline-only" } })).holdout).toEqual(["c"]);
  });

  test("runs no search when no selected candidate uses it", async () => {
    expect((await recorded("no-search-manual", { candidates: { kind: "named", names: ["manual"] } })).search).toBeUndefined();
    expect((await recorded("no-search-baseline", { candidates: { kind: "baseline-only" } })).search).toBeUndefined();
  });
});

test("a candidate compares its optimization's or its definition search's selected change, and is not compared when the search selected none", async () => {
  const searcher = { ...task, execution: { ...task.execution, candidates: { chosen: { search: "definition" as const }, local: { optimization }, manual: { contextChange: change } } } };
  const authored = { ...definition({ study: searcher }), search: { tasks: ["study"], optimization } };
  const problems: Array<string> = [];
  const compared = await fakeRun("compared", authored, async (_optimization, search) => {
    problems.push(search.problem);
    return optimized(change);
  });
  await compared.start({ budgetUSD: 10 });
  const selected = (await compared.result("study")).candidates;
  expect([selected.chosen?.trials, selected.local?.trials, selected.manual?.trials]).toEqual([1, 1, 1]);
  // Both the definition's search and the candidate's own optimization address the definition's problem.
  expect(problems).toEqual([authored.problem, authored.problem]);
  const none = await fakeRun("none-selected", authored, noChange);
  await none.start({ budgetUSD: 10 });
  const skipped = (await none.result("study")).candidates;
  expect([skipped.chosen?.trials, skipped.local?.trials, skipped.manual?.trials]).toEqual([0, 0, 1]);
});
