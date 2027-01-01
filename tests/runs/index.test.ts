import { access, mkdtemp, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { loadCandidate } from "../../src/benchmark/candidates.ts";
import { applyEdits } from "../../src/benchmark/fixture.ts";
import { ExperimentResult, Judgment, RunId, RunRecord, RunRequest } from "../../src/models.ts";
import type { CandidateInput, ContextChange, ContextScore, HarnessProfile, Model, OptimizationResult, BenchmarkInput } from "../../src/models.ts";
import { SessionRequest } from "../../src/harness/opencode/schema.ts";
import type { AgyEffects } from "../../src/harness/agy/session.ts";
import { openModelCaller, openRunAccess } from "../../src/harness/opencode/host.ts";
import { run } from "../../src/runs/index.ts";
import type { RunEffects } from "../../src/runs/index.ts";
import { fakeAgy } from "../harness/agy/fakes.ts";
import { fakeEffects, storedKey } from "../harness/opencode/fakes.ts";

const date = "2026-12-27T12:00:00.000Z";
/** The ID of a run started at `date` whose random draw is 0.99. */
const id = "2026-12-27T120000Z-fd70";
const fixture = { baseCommit: "a".repeat(40), changeCommit: "b".repeat(40), exclude: [], baseEdits: [] };
const model = { providerID: "azure", id: "model", variant: "low" } as const;
const opencode: HarnessProfile = { kind: "opencode", model, agent: "build" };
const agyHarness: HarnessProfile = { kind: "agy", model: "gemini-4-neon-high" };
const change: ContextChange = { description: "Change the guidance", edits: [{ kind: "modify", path: "AGENTS.md", find: "base", replace: "new" }] };
const optimization = { editablePaths: ["AGENTS.md"], trialsPerProposal: 2, maxProposals: 1 };
const rubric = { task: "Do it", materials: "", example: "", checks: [{ id: "done", kind: "recall" as const, question: "Is it done?", required: true }] };
type TaskInput = BenchmarkInput["tasks"][string];
const task: TaskInput = { execution: { prompt: "Do it", withheld: [], outcome: { kind: "response" } }, judgment: rubric, target: 1, trialsPerVariant: 1 };
/** `task` with its own prompt. */
const prompted = (prompt: string, base: TaskInput = task): TaskInput => ({ ...base, execution: { ...base.execution, prompt } });

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "evals-workflow-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function benchmark(tasks: BenchmarkInput["tasks"], extra: Partial<BenchmarkInput> = {}): BenchmarkInput {
  return { problem: "Agents leave tasks undone.", fixture, tasks, ...extra };
}

function optimized(selectedChange: ContextChange | null): OptimizationResult {
  return {
    starting: { score: 0, feedback: [] }, proposals: selectedChange ? [{ proposal: { id: "p1", contextChange: selectedChange }, score: 1, feedback: [] }] : [], rejected: [], selectedChange,
    cost: { searchUSD: 0, optimizerUSD: 0, trials: 0, optimizerCalls: 0 },
  };
}

const noChange = async () => optimized(null);

type Session = number | { costUSD: number; error: string };
const overloaded = (costUSD: number): Session => ({ costUSD, error: "api (529): upstream overloaded" });

type FakeRunOptions = {
  optimize?: RunEffects["optimize"];
  /** The session's cost, or its cost and OpenCode's error for a session that ends failed. */
  onSession?: (request: SessionRequest, signal: AbortSignal, count: number) => Session | Promise<Session>;
  agy?: AgyEffects;
  /** Random draws, used in order before 0.99 for every later draw. */
  draws?: Array<number>;
};

/** The host repository: one `AGENTS.md` reading `base` in every commit. */
async function git([command]: ReadonlyArray<string>): Promise<Buffer> {
  switch (command) {
    case "ls-tree": return Buffer.from("100644 blob 1111\tAGENTS.md\0");
    case "cat-file": return Buffer.from("1111 blob 4\nbase\n");
    default: return Buffer.alloc(0);
  }
}

/** What a test changes in the command it runs: a pilot of every task within $1 unless it says otherwise. */
type CommandOverrides = {
  command?: RunRequest["command"];
  tasks?: { kind: "only"; ids: Array<string> } | { kind: "split"; split: "search" | "holdout" };
  trials?: number;
  concurrency?: number;
  budgetUSD?: number;
  resume?: string;
  /** Candidate files by name and path, or any other candidate input. */
  candidates?: Array<{ name: string; path: string } | CandidateInput>;
};

/** The trials per variant `run.json` records for each task. */
const recordedTrials = (record: RunRecord) => Object.values(z.record(z.string(), z.object({ experiment: z.object({ trialsPerVariant: z.number() }) })).parse(record.tasks)).map(({ experiment }) => experiment.trialsPerVariant);

async function fakeRun(label: string, authored: BenchmarkInput, { optimize = noChange, onSession = () => 0, agy = fakeAgy().effects, draws = [] }: FakeRunOptions = {}) {
  const file = join(root, `${label}.mjs`);
  await writeFile(file, `export default async () => (${JSON.stringify(authored)});`);
  const manual = join(root, "manual.json");
  await writeFile(manual, JSON.stringify(change));
  const runsDir = join(root, label);
  const seen = {
    signals: [] as Array<AbortSignal>, removed: false, disposed: false, interrupt: () => {}, credentialsRead: [] as Array<string>, logged: [] as Array<string>,
    sandboxes: 0, opened: [] as Array<string>, firstPrint: Promise.withResolvers<string>(), printed: [] as Array<string>, requests: [] as Array<SessionRequest>,
    agents: [] as Array<string>, judged: 0,
  };
  const effects: RunEffects = {
    agy,
    now: () => new Date(date),
    random: () => draws.shift() ?? 0.99,
    optimize,
    print: (line) => { seen.printed.push(line); seen.firstPrint.resolve(line); },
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
        seen.requests.push(request);
        seen.agents.push(await readFile(join(request.workspace, "AGENTS.md"), "utf8"));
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
  // OpenCode lists only the judge model and stores only an Azure key.
  const opencodeEffects = (judgeModel: Model) => {
    const fake = fakeEffects({
      models: [judgeModel],
      providers: { azure: { settings: { baseURL: "https://model.invalid/v1" } } },
      generate: async () => (seen.judged += 1, { text: '{"checks":{"done":{"passed":true,"reason":"done"}}}', cost: 0 }),
    }, { azure: JSON.stringify([storedKey("azure", "session-key")]) });
    seen.credentialsRead = fake.reads;
    return fake.effects;
  };
  const out = (runId = id) => join(runsDir, runId);
  return {
    out: out(), seen, manual,
    /** Runs `command`, a pilot of every task within $1 unless it says otherwise, on `harness`. */
    start: ({ candidates, ...command }: CommandOverrides = {}, harness: HarnessProfile = opencode) => run({
      request: RunRequest.parse({
        command: "pilot", benchmark: file, budgetUSD: 1, tasks: { kind: "all" }, ...command,
        ...(candidates && { candidates: candidates.map((candidate) => ("kind" in candidate ? candidate : { kind: "file", ...candidate })) }),
      }),
      repository: root, runsDir, git, judge: model, harness: { name: harness.kind, profile: harness }, entrypoint: "/evals/cli.js",
    }, {
      openRunAccess: (judgeModel, sessionModel) => (seen.opened.push("run access"), openRunAccess(judgeModel, sessionModel, opencodeEffects(judgeModel))),
      openModelCaller: (judgeModel) => (seen.opened.push("model caller"), openModelCaller(judgeModel, opencodeEffects(judgeModel))),
    }, effects),
    record: async (runId = id) => RunRecord.parse(JSON.parse(await readFile(join(out(runId), "run.json"), "utf8"))),
    result: async (taskId: string, runId = id) => ExperimentResult.parse(JSON.parse(await readFile(join(out(runId), taskId, "result.json"), "utf8"))),
  };
}

/** The totals of a finished run's record. */
function totals(record: RunRecord) {
  if (record.status !== "finished") {
    throw new Error("the run did not finish");
  }
  return record.totals;
}

/** A comparison with the `manual` candidate. */
const compareManual = (work: { manual: string }, extra: CommandOverrides = {}): CommandOverrides => ({ command: "compare", candidates: [{ name: "manual", path: work.manual }], ...extra });

test("a compare runs the baseline and each candidate blind, each candidate's trials on its changed context", async () => {
  const work = await fakeRun("compare", benchmark({ study: { ...task, trialsPerVariant: 2 } }));
  const output = await work.start(compareManual(work));
  expect([...work.seen.agents].sort()).toEqual(["base", "base", "new", "new"]);
  expect(await work.result("study")).toMatchObject({ baseline: { trials: 2, scored: 2 }, candidates: { manual: { trials: 2, scored: 2, decision: "not-accepted" } } });
  const record = await work.record();
  expect(record.command === "compare" && record.candidates).toEqual({ manual: { source: "manual.json", contextChange: change } });
  expect(output).toEqual({ run: record, result: { kind: "comparison", tasks: { study: await work.result("study") }, holdout: null } });
  const judgments = z.array(Judgment).parse(JSON.parse(await readFile(join(work.out, "study", "judgments.json"), "utf8")));
  expect(JSON.stringify(judgments)).not.toMatch(/study-|manual|baseline/);
});

test("a pilot runs three trials of each task's baseline, whatever trials per variant the task sets for a compare", async () => {
  const work = await fakeRun("pilot", benchmark({ study: { ...task, trialsPerVariant: 7 }, other: { ...task, trialsPerVariant: undefined } }));
  await work.start();
  expect(recordedTrials(await work.record())).toEqual([3, 3]);
  expect((await work.result("study")).candidates).toEqual({});
  const compared = await fakeRun("compare-trials", benchmark({ study: { ...task, trialsPerVariant: 2 }, other: { ...task, trialsPerVariant: undefined } }));
  await compared.start(compareManual(compared, { budgetUSD: 10 }));
  expect(recordedTrials(await compared.record())).toEqual([2, 5]);
});

test("each session gets the benchmark's permission rules followed by its task's own", async () => {
  const benchmarkRule = { action: "question", resource: "*", effect: "deny" as const };
  const taskRule = { action: "bash", resource: "git push*", effect: "deny" as const };
  const work = await fakeRun("permissions", benchmark({ study: { ...task, execution: { ...task.execution, permissions: [taskRule] } }, other: prompted("Do other.") }, { permissions: [benchmarkRule] }));
  await work.start({ trials: 1 });
  expect(Object.fromEntries(work.seen.requests.map((request) => [request.prompt, request.permissions]))).toEqual({ "Do it": [benchmarkRule, taskRule], "Do other.": [benchmarkRule] });
});

test("a run started in the same second as another draws a new ID instead of sharing its directory", async () => {
  const work = await fakeRun("same-second", benchmark({ study: task }), { draws: [0.99, 0.99, 0.5] });
  await work.start({ trials: 1 });
  await work.start({ trials: 1 });
  expect((await readdir(join(root, "same-second"))).sort()).toEqual(["2026-12-27T120000Z-8000", id]);
  expect((await work.record("2026-12-27T120000Z-8000")).run.id).toBe("2026-12-27T120000Z-8000");
});

test("a claude-agent session needs no OpenCode claude-agent sign-in", async () => {
  const claude: HarnessProfile = { kind: "opencode", model: { providerID: "claude-agent", id: "opus", variant: "medium" }, agent: "build" };
  const work = await fakeRun("claude-session", benchmark({ study: task }));
  await work.start(compareManual(work), claude);
  expect(work.seen.credentialsRead).toEqual(["azure"]);
  expect((await work.result("study")).candidates.manual).toBeDefined();
});

test("spending the budget stops new work without aborting sessions already started", async () => {
  const secondStarted = Promise.withResolvers<void>();
  const work = await fakeRun("budget", benchmark({ study: task }), {
    onSession: async (_request, _signal, count) => {
      if (count === 2) {
        secondStarted.resolve();
      }
      await secondStarted.promise;
      return 2;
    },
  });
  await work.start({ concurrency: 2, trials: 3 });
  expect(work.seen.signals.map((signal) => signal.aborted)).toEqual([false, false]);
  expect(totals(await work.record())).toMatchObject({ spentUSD: 4, overBudget: true, stopped: false });
});

test("a session OpenCode reports as failed runs once more, both sessions' costs are spent, and the trial is judged when the second succeeds", async () => {
  const work = await fakeRun("retry", benchmark({ study: task }), { onSession: (_request, _signal, count) => (count === 1 ? overloaded(0.25) : 0.5) });
  await work.start({ concurrency: 1, trials: 1 });
  expect(work.seen.signals).toHaveLength(2);
  expect(work.seen.logged).toContain("trial retrying");
  expect((await work.result("study")).baseline).toMatchObject({ trials: 1, scored: 1 });
  expect(totals(await work.record()).spentUSD).toBe(0.75);
});

test("a failed session whose own cost spends the budget does not run again, and its cost is spent once", async () => {
  const work = await fakeRun("retry-budget", benchmark({ study: task }), { onSession: () => overloaded(2) });
  await work.start({ concurrency: 1, trials: 1 });
  expect(work.seen.signals).toHaveLength(1);
  expect(work.seen.logged).not.toContain("trial retrying");
  expect(totals(await work.record()).spentUSD).toBe(2);
});

test("a session that fails after SIGINT does not run again", async () => {
  const work = await fakeRun("retry-interrupt", benchmark({ study: task }), {
    onSession: () => {
      work.seen.interrupt();
      return overloaded(0);
    },
  });
  await work.start({ concurrency: 1, trials: 1 });
  expect(work.seen.signals).toHaveLength(1);
  expect(work.seen.logged).not.toContain("trial retrying");
});

test("SIGINT cancels active work without running it again, cleans up the session and records a stopped run", async () => {
  let sessionRoot = "";
  const work = await fakeRun("interrupt", benchmark({ study: task }), {
    onSession: (request, signal) => {
      sessionRoot = dirname(dirname(request.state));
      work.seen.interrupt();
      signal.throwIfAborted();
      return 0;
    },
  });
  await work.start({ concurrency: 1 });
  expect(work.seen.signals.map((signal) => signal.aborted)).toEqual([true]);
  expect(work.seen).toMatchObject({ removed: true, disposed: true });
  expect(totals(await work.record()).stopped).toBe(true);
  await expect(access(sessionRoot)).rejects.toMatchObject({ code: "ENOENT" });
});

test("tasks share the run's session slots, and a task records and prints its result while another task's session still runs", async () => {
  const seenBySlow: Array<unknown> = [];
  const work = await fakeRun("pooled", benchmark({ slow: prompted("Do slow."), fast: task }), {
    onSession: async (request) => {
      if (request.prompt === "Do slow.") {
        // The slow session ends only once the fast task has printed its result.
        seenBySlow.push(JSON.parse(await work.seen.firstPrint.promise), await work.result("fast"), await readFile(join(work.out, "fast", "assignment.json"), "utf8"));
      }
      return 0;
    },
  });
  await work.start({ concurrency: 2, trials: 1 });
  expect(work.seen.signals).toHaveLength(2);
  expect(seenBySlow).toMatchObject([{ experimentId: "fast" }, { experimentId: "fast", baseline: { trials: 1, scored: 1 } }, expect.stringContaining("blindIds")]);
  expect((await work.result("slow")).baseline).toMatchObject({ trials: 1, scored: 1 });
});

test("a task that fails stops other tasks' queued trials from starting, and their running sessions finish before the run rejects", async () => {
  const failed = Promise.withResolvers<void>();
  const work = await fakeRun("task-fails", benchmark({ failing: prompted("Do failing."), busy: prompted("Do busy."), queued: prompted("Do queued.") }), {
    onSession: async (request) => {
      if (request.prompt === "Do failing.") {
        // The failing task's directory goes away, so recording its outcome fails once its session ends.
        await rm(join(work.out, "failing"), { recursive: true });
        setImmediate(() => setImmediate(() => failed.resolve()));
      } else {
        await failed.promise;
      }
      return 0;
    },
  });
  await expect(work.start({ concurrency: 1, trials: 1 })).rejects.toThrow(/ENOENT/);
  expect(work.seen.requests.map(({ prompt }) => prompt)).toEqual(["Do failing.", "Do busy."]);
  expect(await readdir(join(work.out, "busy"))).toContain("outcome-busy-baseline-0.json");
  expect(totals(await work.record()).stopped).toBe(false);
});

test("an agy run judges on the judge model alone and runs its sessions in agy, outside the sandbox", async () => {
  const agy = fakeAgy();
  const work = await fakeRun("agy", benchmark({ study: task }), { agy: agy.effects });
  await work.start({ trials: 1 }, agyHarness);
  expect(work.seen).toMatchObject({ opened: ["model caller"], sandboxes: 0, signals: [] });
  expect(agy.starts).toHaveLength(1);
  expect((await work.result("study")).baseline).toMatchObject({ trials: 1, scored: 1, passes: 1 });
  const record = await work.record();
  expect(record.execution.harness).toEqual(agyHarness);
  expect(record.run.harness).toBe("agy");
});

/** A task with checks of each kind, with its own judge materials and example. */
const graded = (taskId: string): TaskInput => ({
  execution: { prompt: `Do ${taskId}.`, withheld: [], outcome: { kind: "response" } },
  judgment: {
    task: "Grade it.",
    materials: `materials of ${taskId}`,
    checks: [
      { id: "done", question: "Is it done?", required: true, kind: "recall" },
      { id: "short", question: "Is it short?", required: false, kind: "precision" },
      { id: "kind", question: "Is it kind?", required: false },
    ],
    example: `example of ${taskId}`,
  },
  target: 2 / 3,
  trialsPerVariant: 3,
});
const twoTasks = benchmark({ writing: graded("writing"), review: graded("review") });

/** The concurrency a pilot of `authored` on `harness` records. */
async function recordedConcurrency(label: string, harness: HarnessProfile, command: CommandOverrides = {}) {
  const work = await fakeRun(label, twoTasks);
  await work.start({ trials: 1, ...command }, harness);
  const record = await work.record();
  expect(record.execution).toMatchObject({ harness, sessionTimeoutMinutes: 30 });
  return record.invocations[0]?.concurrency;
}

describe("task selection and record", () => {
  test("runs and records only the selected tasks, with the trials override, their checks and no judge materials", async () => {
    const work = await fakeRun("only", twoTasks);
    await work.start({ tasks: { kind: "only", ids: ["review"] }, trials: 1 });
    const record = await work.record();
    expect(record.run.id).toBe(id);
    expect(record.problem).toBe(twoTasks.problem);
    expect(Object.keys(record.tasks)).toEqual(["review"]);
    expect(record.tasks.review?.judgment.checks).toEqual({ required: ["done"], reported: ["short", "kind"], precision: ["short"], recall: ["done"] });
    expect(JSON.stringify(record)).not.toMatch(/materials of|example of/);
    expect((await work.result("review")).baseline.trials).toBe(1);
    await expect(access(join(work.out, "writing"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.each([
    { split: "search" as const, selected: ["a", "b"] },
    { split: "holdout" as const, selected: ["c"] },
  ])("selects the benchmark's $split tasks", async ({ split, selected }) => {
    const work = await fakeRun(`split-${split}`, benchmark({ a: task, b: prompted("Do b."), c: prompted("Do c.") }, { holdout: ["c"] }));
    await work.start({ tasks: { kind: "split", split }, trials: 1 });
    expect(Object.keys((await work.record()).tasks)).toEqual(selected);
  });

  test("refuses an unknown task, naming the benchmark's tasks", async () => {
    await expect((await fakeRun("missing", twoTasks)).start({ tasks: { kind: "only", ids: ["missing"] } })).rejects.toThrow(/no task missing; the benchmark declares writing, review/);
  });

  test("pools the holdout and records it only when every holdout task runs", async () => {
    const held = benchmark({ a: task, b: prompted("Do b."), c: prompted("Do c.") }, { holdout: ["b", "c"] });
    const all = await fakeRun("holdout-all", held);
    await all.start(compareManual(all, { budgetUSD: 10 }));
    const record = await all.record();
    expect(record.command !== "search" && record.experiment.holdout).toEqual(["b", "c"]);
    expect(JSON.parse(await readFile(join(all.out, "holdout.json"), "utf8"))).toMatchObject({ tasks: ["b", "c"], baseline: { trials: 2 }, candidates: { manual: { trials: 2 } } });
    const one = await fakeRun("holdout-one", held);
    await one.start({ tasks: { kind: "only", ids: ["b"] }, trials: 1 });
    const partial = await one.record();
    expect(partial.command !== "search" && partial.experiment.holdout).toBeUndefined();
    await expect(access(join(one.out, "holdout.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("records the harness, and runs sessions four at a time on a Claude subscription, three on agy, six otherwise, or as the profile or command says", async () => {
    const claude: HarnessProfile = { kind: "opencode", model: { providerID: "claude-agent", id: "opus", variant: "medium" }, agent: "build" };
    expect(await recordedConcurrency("azure", opencode)).toBe(6);
    expect(await recordedConcurrency("claude", claude)).toBe(4);
    expect(await recordedConcurrency("agy-default", agyHarness)).toBe(3);
    expect(await recordedConcurrency("profile", { ...opencode, concurrency: 2 })).toBe(2);
    expect(await recordedConcurrency("override", { ...opencode, concurrency: 2 }, { concurrency: 1 })).toBe(1);
  });

  test("refuses to run a seeded task on agy, before any harness opens", async () => {
    const seed = [{ role: "user" as const, text: "Hi" }, { role: "assistant" as const, text: "Hello" }];
    const review = graded("review");
    const seeded = benchmark({ writing: graded("writing"), review: { ...review, execution: { ...review.execution, seed } } });
    const refused = await fakeRun("seeded-agy", seeded);
    await expect(refused.start({}, agyHarness)).rejects.toThrow(/agy harness cannot continue a seeded conversation, which review need/);
    expect(refused.seen.opened).toEqual([]);
    const writing = await fakeRun("seeded-agy-writing", seeded);
    await writing.start({ tasks: { kind: "only", ids: ["writing"] }, trials: 1 }, agyHarness);
    expect(Object.keys((await writing.record()).tasks)).toEqual(["writing"]);
  });

  test("refuses a candidate that edits a task's withheld or outcome file, before any harness opens", async () => {
    const withheld = { ...task, execution: { ...task.execution, withheld: ["AGENTS.md"] } };
    const work = await fakeRun("clash", benchmark({ study: withheld }));
    await expect(work.start(compareManual(work))).rejects.toThrow(/candidate manual edits AGENTS.md, a withheld or outcome file of task study/);
    expect(work.seen.opened).toEqual([]);
  });

  test("refuses a candidate patch whose hunks do not apply, before any harness opens or the run directory exists", async () => {
    const work = await fakeRun("stale-patch", benchmark({ study: task }));
    const stale = join(root, "stale.patch");
    await writeFile(stale, "--- a/AGENTS.md\n+++ b/AGENTS.md\n@@ -1 +1 @@\n-other\n+new\n");
    await expect(work.start({ command: "compare", candidates: [{ name: "stale", path: stale }] })).rejects.toThrow(/cannot patch AGENTS.md: its hunks do not apply/);
    expect(work.seen.opened).toEqual([]);
    await expect(access(join(root, "stale-patch"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("search", () => {
  const searching = benchmark({ a: prompted("Do a."), b: prompted("Do b."), c: prompted("Do c.") }, { search: optimization, holdout: ["c"] });

  test("writes the selected change as candidate.json and candidate.patch, which compare reads back alike, and runs no comparison", async () => {
    const tasks: Array<ReadonlyArray<string>> = [];
    const work = await fakeRun("search", searching, { optimize: async (_optimization, search) => (tasks.push(search.tasks), optimized(change)) });
    const output = await work.start({ command: "search" });
    expect(tasks).toEqual([["a", "b"]]);
    expect(JSON.parse(await readFile(join(work.out, "optimization.json"), "utf8"))).toMatchObject({ selectedChange: change });
    const starting = new Map([["AGENTS.md", { content: Buffer.from("base"), executable: false }]]);
    const fromJson = await loadCandidate("gepa", join(work.out, "candidate.json"));
    const fromPatch = await loadCandidate("gepa", join(work.out, "candidate.patch"));
    expect(fromJson).toEqual(change);
    expect(applyEdits(starting, fromPatch.edits)).toEqual(applyEdits(starting, change.edits));
    expect(JSON.parse(work.seen.printed.at(-1) ?? "")).toEqual({
      search: { starting: 0, proposals: [{ id: "p1", score: 1 }], selected: "p1" },
      candidate: { json: join(work.out, "candidate.json"), patch: join(work.out, "candidate.patch") },
    });
    expect((await readdir(work.out)).filter((name) => ["a", "b", "c"].includes(name))).toEqual([]);
    const record = await work.record();
    expect(record.command === "search" && record.search).toEqual(optimization);
    expect(totals(record).search).toMatchObject({ selected: true });
    expect(output.result).toEqual({
      kind: "search", optimization: JSON.parse(await readFile(join(work.out, "optimization.json"), "utf8")),
      candidate: { json: join(work.out, "candidate.json"), patch: join(work.out, "candidate.patch") },
    });
  });

  test("a compare takes a candidate inline or the one a search run selected, recording where each came from", async () => {
    const work = await fakeRun("search-then-compare", searching, { optimize: async () => optimized(change) });
    await work.start({ command: "search" });
    const searched = RunId.parse("2026-12-27T120000Z-0001");
    await rename(work.out, join(dirname(work.out), searched));
    const inline: ContextChange = { description: "Inline guidance", edits: [{ kind: "modify", path: "AGENTS.md", find: "base", replace: "inline" }] };
    const output = await work.start({ command: "compare", tasks: { kind: "only", ids: ["a"] }, trials: 1, candidates: [{ name: "gepa", kind: "run", runId: searched }, { name: "typed", kind: "inline", contextChange: inline }] });
    expect(output.run.command === "compare" && output.run.candidates).toEqual({ gepa: { source: `run:${searched}`, contextChange: change }, typed: { source: "inline", contextChange: inline } });
    expect(work.seen.agents.slice(-3).sort()).toEqual(["base", "inline", "new"]);
  });

  test("writes no candidate when no change is selected", async () => {
    const work = await fakeRun("search-none", searching);
    await work.start({ command: "search" });
    expect(JSON.parse(work.seen.printed.at(-1) ?? "")).toMatchObject({ candidate: null });
    await expect(access(join(work.out, "candidate.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.each([
    { name: "a holdout task", authored: searching, tasks: { kind: "only" as const, ids: ["a", "c"] }, message: /search must not run on holdout task c/ },
    { name: "a benchmark without a search", authored: benchmark({ a: task }), tasks: undefined, message: /no `search`/ },
    { name: "too few examples", authored: benchmark({ a: task }, { search: { ...optimization, trialsPerProposal: 1 } }), tasks: undefined, message: /at least two examples/ },
  ])("refuses $name, before any harness opens", async ({ name, authored, tasks, message }) => {
    const work = await fakeRun(`search-refused-${name.replaceAll(" ", "-")}`, authored);
    await expect(work.start({ command: "search", ...(tasks && { tasks }) })).rejects.toThrow(message);
    expect(work.seen.opened).toEqual([]);
  });
});

/** Scores the starting context on one search trial of `a` and reports that score's cost as the search's, as the optimizer does. */
const scoreStarting: RunEffects["optimize"] = async (_optimization, _search, _contexts, deps) => {
  const score = await deps.evaluate(null, [{ task: "a", slot: 0 }]);
  return { ...optimized(null), cost: { searchUSD: score.costUSD, optimizerUSD: 0, trials: 1, optimizerCalls: 0 } };
};

/** An optimizer that scores the starting context on `examples` once, keeping the score, and selects no change. */
function scoringOnce(examples: Parameters<Parameters<RunEffects["optimize"]>[3]["evaluate"]>[1]) {
  const scores: Array<ContextScore> = [];
  const optimize: RunEffects["optimize"] = async (_optimization, _search, _contexts, deps) => {
    scores.push(await deps.evaluate(null, examples));
    return optimized(null);
  };
  return { optimize, scores };
}

describe("search batches", () => {
  const three = benchmark({ a: prompted("Do a."), b: prompted("Do b."), c: prompted("Do c.") }, { search: optimization });
  const searchingThree = (options: FakeRunOptions) => fakeRun("search-batch", three, options);

  test("a retried search trial's search cost includes its failed session, as the run's spending does", async () => {
    const work = await fakeRun("retry-search", benchmark({ a: task }, { search: optimization }), { optimize: scoreStarting, onSession: (_request, _signal, count) => (count === 1 ? overloaded(0.25) : 0.5) });
    await work.start({ command: "search" });
    expect(work.seen.signals).toHaveLength(2);
    expect(totals(await work.record())).toMatchObject({ spentUSD: 0.75, search: { searchUSD: 0.75 } });
  });

  test("search batch feedback follows the input example order, not the task execution order", async () => {
    const order: Array<string> = [];
    const scoring = scoringOnce([{ task: "b", slot: 3 }, { task: "a", slot: 2 }, { task: "b", slot: 1 }]);
    const work = await searchingThree({ optimize: scoring.optimize, onSession: (request) => (order.push(request.prompt), 1) });
    await work.start({ command: "search", concurrency: 1, budgetUSD: 10 });
    expect(order).toEqual(["Do a.", "Do b.", "Do b."]);
    expect(scoring.scores).toMatchObject([{ kind: "scored", costUSD: 3 }]);
    const [score] = scoring.scores;
    expect(score?.kind === "scored" && score.feedback.map(({ trialId }) => trialId)).toEqual(["b-search-starting-3", "a-search-starting-2", "b-search-starting-1"]);
  });

  test("an incomplete search batch preserves incurred cost and never starts later tasks", async () => {
    const order: Array<string> = [];
    const scoring = scoringOnce(["c", "b", "a"].map((taskId) => ({ task: taskId, slot: 0 })));
    const work = await searchingThree({ optimize: scoring.optimize, onSession: (request) => (order.push(request.prompt), request.prompt === "Do b." ? overloaded(2) : 1) });
    await work.start({ command: "search", concurrency: 1, budgetUSD: 10 });
    expect(order).toEqual(["Do a.", "Do b.", "Do b."]);
    expect(scoring.scores).toMatchObject([{ kind: "incomplete", costUSD: 5 }]);
  });

  test("search tasks of one batch run their trials at the same time, sharing the run's session slots", async () => {
    const allStarted = Promise.withResolvers<void>();
    const scoring = scoringOnce(["c", "a", "b"].map((taskId) => ({ task: taskId, slot: 0 })));
    const work = await searchingThree({
      optimize: scoring.optimize,
      onSession: async (_request, _signal, count) => {
        if (count === 3) {
          allStarted.resolve();
        }
        await allStarted.promise;
        return 1;
      },
    });
    await work.start({ command: "search", concurrency: 3, budgetUSD: 10 });
    const [score] = scoring.scores;
    expect(score).toMatchObject({ kind: "scored", costUSD: 3 });
    expect(score?.kind === "scored" && score.feedback.map(({ trialId }) => trialId)).toEqual(["c-search-starting-0", "a-search-starting-0", "b-search-starting-0"]);
  });
});

/** Resolves once `seen` has made `count` judge calls. */
async function judgedAtLeast(seen: { judged: number }, count: number): Promise<void> {
  if (seen.judged < count) {
    await new Promise(setImmediate);
    await judgedAtLeast(seen, count);
  }
}

/** A compare of task `a` with the `manual` candidate, one trial per variant, and the number of harnesses it opened. */
async function compared(label: string) {
  const work = await fakeRun(label, benchmark({ a: task }));
  await work.start(compareManual(work, { trials: 1 }));
  return { work, opened: work.seen.opened.length };
}

describe("resume", () => {
  test("skips a complete task and resumes a task whose result is incomplete because the budget ran out, adding the invocation to the record", async () => {
    let costOfB = 2;
    const work = await fakeRun("resume-budget", benchmark({ a: prompted("Do a."), b: prompted("Do b.") }, { holdout: ["a", "b"] }), {
      // b's session ends only once both of a's outcomes are being judged.
      onSession: async (request) => (request.prompt === "Do b." ? (await judgedAtLeast(work.seen, 2), costOfB) : 0),
    });
    // b's first session spends the budget, so its outcome is not judged, its second trial never starts and its result is incomplete.
    await work.start({ concurrency: 1, trials: 2 });
    expect((await work.result("a")).baseline).toMatchObject({ trials: 2, scored: 2 });
    expect((await work.result("b")).baseline).toMatchObject({ trials: 2, scored: 0, passRate: null });
    const before = work.seen.requests.length;
    costOfB = 0;
    await work.start({ concurrency: 1, trials: 2, budgetUSD: 10, resume: id });
    expect(work.seen.requests.slice(before).map(({ prompt }) => prompt)).toEqual(["Do b."]);
    expect((await work.result("b")).baseline).toMatchObject({ trials: 2, scored: 2, passes: 2 });
    expect(JSON.parse(await readFile(join(work.out, "holdout.json"), "utf8"))).toMatchObject({ baseline: { trials: 4, passes: 4 } });
    const record = await work.record();
    expect(record.invocations.map((invocation) => invocation.status === "finished" && [invocation.budgetUSD, invocation.spentUSD, invocation.overBudget])).toEqual([[1, 2, true], [10, 0, false]]);
    expect(totals(record)).toMatchObject({ spentUSD: 2, overBudget: false });
    expect(work.seen.logged).toContain("task already complete");
  });

  test("keeps captured outcomes and their scored judgments, judges a captured outcome without one, and reruns a trial without an outcome", async () => {
    const work = await fakeRun("resume-partial", benchmark({ a: task }));
    await work.start({ trials: 3 });
    const dir = join(work.out, "a");
    const kept = z.object({ blindId: z.string() }).parse(JSON.parse(await readFile(join(dir, "judgment-a-baseline-0.json"), "utf8")));
    // As if the run stopped before the task ended: one trial without an outcome, one outcome not yet judged.
    await writeFile(join(dir, "outcome-a-baseline-1.json"), JSON.stringify({ kind: "error", trialId: "a-baseline-1", error: "not started: the run was stopped or the budget was spent" }));
    await unlink(join(dir, "judgment-a-baseline-2.json"));
    await unlink(join(dir, "result.json"));
    const [sessions, judged] = [work.seen.requests.length, work.seen.judged];
    await work.start({ trials: 3, resume: id });
    expect(work.seen.requests.length - sessions).toBe(1);
    expect(work.seen.judged - judged).toBe(2);
    const judgments = z.array(Judgment).parse(JSON.parse(await readFile(join(dir, "judgments.json"), "utf8")));
    expect(judgments.map(({ blindId }) => blindId)).toContain(kept.blindId);
    expect((await work.result("a")).baseline).toMatchObject({ trials: 3, scored: 3 });
    const assignment = z.object({ order: z.array(z.string()) }).parse(JSON.parse(await readFile(join(dir, "assignment.json"), "utf8")));
    expect(assignment.order).toEqual(["a-baseline-0", "a-baseline-2", "a-baseline-1"]);
  });

  test.each([
    { name: "its trials per variant", resumed: (work: { manual: string }) => compareManual(work, { trials: 2 }), message: /differs from it in the trials per variant of task a/ },
    { name: "its command and candidates", resumed: () => ({ trials: 1 }), message: /differs from it in the command \(it is a compare\), the candidates/ },
  ])("refuses, before any harness opens, a run that differs in $name", async ({ name, resumed, message }) => {
    const { work, opened } = await compared(`resume-${name.replaceAll(" ", "-")}`);
    await expect(work.start({ ...resumed(work), resume: id })).rejects.toThrow(message);
    expect(work.seen.opened.length).toBe(opened);
  });

  test("refuses, before any harness opens, a run on another harness", async () => {
    const { work, opened } = await compared("resume-harness");
    await expect(work.start(compareManual(work, { trials: 1, resume: id }), agyHarness)).rejects.toThrow(/differs from it in the harness/);
    expect(work.seen.opened.length).toBe(opened);
  });

  test("refuses, before any harness opens, a run whose candidate file now holds another change", async () => {
    const { work, opened } = await compared("resume-candidate");
    await writeFile(work.manual, JSON.stringify({ ...change, description: "Other guidance" }));
    await expect(work.start(compareManual(work, { trials: 1, resume: id }))).rejects.toThrow(/differs from it in the candidates/);
    expect(work.seen.opened.length).toBe(opened);
  });

  test("refuses a run the runs directory has no record of", async () => {
    const { work } = await compared("resume-missing");
    await expect(work.start({ resume: "2026-12-27T120000Z-0000" })).rejects.toThrow(/no recorded run 2026-12-27T120000Z-0000/);
  });

  test("a stale candidate patch fails before the resumed run records another invocation", async () => {
    const { work } = await compared("resume-stale");
    const stale = join(root, "stale.patch");
    await writeFile(stale, "--- a/AGENTS.md\n+++ b/AGENTS.md\n@@ -1 +1 @@\n-other\n+new\n");
    await expect(work.start({ command: "compare", candidates: [{ name: "manual", path: stale }], trials: 1, resume: id })).rejects.toThrow(/hunks do not apply/);
    expect((await work.record()).invocations).toHaveLength(1);
  });

  test("resumes a run whose harness profile now sets another concurrency, recording each invocation's", async () => {
    const work = await fakeRun("resume-concurrency", benchmark({ a: task }));
    await work.start({ trials: 1 }, { ...opencode, concurrency: 2 });
    await work.start({ trials: 1, resume: id }, { ...opencode, concurrency: 3 });
    expect((await work.record()).invocations.map(({ concurrency }) => concurrency)).toEqual([2, 3]);
  });
});
