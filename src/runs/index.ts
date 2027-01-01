/**
 * Runs a pilot, comparison or search: plans the run from the benchmark, the harness profile, the judge and the request,
 * records it in `run.json` as it starts, runs it, and records how it ended. A run moves from planned, with nothing opened,
 * to active, with its harness and directory open, to finished, with its final record written.
 */
import { randomInt } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pino } from "pino";
import type { DestinationStream, Logger } from "pino";
import { loadCandidate } from "../benchmark/candidates.ts";
import { fixturePlanner, prepareUpstreamCopies } from "../benchmark/fixture.ts";
import type { FixturePlanner, Git } from "../benchmark/fixture.ts";
import { loadBenchmark, resolveTask, searchTask, searchTaskIds, selectTaskIds } from "../benchmark/index.ts";
import type { ResolvedTask, SearchTask } from "../benchmark/index.ts";
import { harnessAdapter } from "../harness/index.ts";
import type { HarnessAdapter, RunAccess, SessionEffects } from "../harness/index.ts";
import { RunId } from "../models.ts";
import type { Benchmark, CandidateInput, CandidateRecord, HarnessProfile, Invocation, Model, Rubric, RunConfiguration, RunOutput, RunRecord, RunRequest } from "../models.ts";
import { optimizeContext } from "../optimize/index.ts";
import { trackBudget, workPool } from "../orchestration.ts";
import type { Budget } from "../orchestration.ts";
import { getRun, readRunResult, readSearchCandidate, writeRun } from "./artifacts.ts";
import { checkCandidatePaths, planTasks, runComparison } from "./compare.ts";
import type { ComparisonPlan, RunFiles } from "./compare.ts";
import { checkResumable } from "./resume.ts";
import type { ComparisonConfiguration } from "./resume.ts";
import { runSearch } from "./search.ts";
import type { SearchPlan } from "./search.ts";
import type { RunContext } from "./trials.ts";

export type RunOptions = {
  /** What to run, with its benchmark and candidate paths absolute. */
  request: RunRequest;
  /** The fixture repository's root. */
  repository: string;
  git: Git;
  /** The directory each run's directory is created in. */
  runsDir: string;
  /** The harness profile task sessions run on, by its name in the evals config. */
  harness: { name: string; profile: HarnessProfile };
  /** The judge and optimizer model. */
  judge: Model;
  /** The module a sandboxed session runs, as `internal session-runner`. */
  entrypoint: string;
};

export type RunEffects = SessionEffects & {
  optimize: typeof optimizeContext;
  now(): Date;
  random: () => number;
  onInterrupt(interrupt: () => void): () => void;
  progress: DestinationStream;
  /** Prints one line of the run's results. */
  print: (line: string) => void;
};

/**
 * This process's run effects, with `session` as its sessions' host effects and `print` printing result lines. How the
 * run listens for interrupts is the caller's.
 */
export function processRunEffects(session: SessionEffects, print: (line: string) => void): Omit<RunEffects, "onInterrupt"> {
  return { ...session, optimize: optimizeContext, now: () => new Date(), progress: pino.destination(2), print, random: () => randomInt(2 ** 32) / 2 ** 32 };
}

type SearchConfiguration = Extract<RunConfiguration, { command: "search" }>;
type RunBase = Omit<SearchConfiguration, "command" | "search" | "tasks">;

/** What a run does once it starts: a pilot or comparison, or a search, with the configuration it records. */
type Work =
  | { kind: "comparison"; configuration: ComparisonConfiguration; plan: ComparisonPlan }
  | { kind: "search"; configuration: SearchConfiguration; plan: SearchPlan };

/** A run ID for a run started at `started`: its UTC time to the second and four random hex digits. */
function newRunId(started: Date, random: () => number): RunId {
  const suffix = Math.floor(random() * 65_536).toString(16).padStart(4, "0");
  return RunId.parse(`${started.toISOString().slice(0, 19).replaceAll(":", "")}Z-${suffix}`);
}

/** The IDs of the checks in `checks` that `keep` holds for. */
function checkIds(checks: Rubric["checks"], keep: (check: Rubric["checks"][number]) => boolean): Array<string> {
  return checks.filter(keep).map((check) => check.id);
}

/** A selected task as `run.json` records it: its resolved execution and its checks, without the judge's materials or example. */
function describeTask(task: SearchTask): SearchConfiguration["tasks"][string] {
  const all = task.judgment.checks;
  const checks = {
    required: checkIds(all, (check) => check.required),
    reported: checkIds(all, (check) => !check.required),
    precision: checkIds(all, (check) => check.kind === "precision"),
    recall: checkIds(all, (check) => check.kind === "recall"),
  };
  return { execution: { ...task.execution, fixture: task.fixture, permissions: [...task.permissions] }, judgment: { checks } };
}

function describeCompared(task: ResolvedTask): ComparisonConfiguration["tasks"][string] {
  return { ...describeTask(task), experiment: { trialsPerVariant: task.trialsPerVariant, target: task.target } };
}

function baseConfiguration(benchmark: Benchmark, benchmarkPath: string, options: RunOptions, effects: RunEffects): RunBase {
  const started = effects.now();
  return {
    run: { id: newRunId(started, effects.random), started: started.toISOString(), benchmark: { path: benchmarkPath }, harness: options.harness.name },
    problem: benchmark.problem,
    environment: { runtime: { platform: process.platform, node: process.versions.node }, model: options.judge },
    // Each model step is one request, and each agy tool call one step; 200 bounds a looping session well above the steps a task needs.
    execution: { harness: options.harness.profile, sessionTimeoutMinutes: 30, maxStepsPerSession: 200 },
    judgment: { judgmentTimeoutMinutes: 15, judgmentsPerOutcome: 1, ...(benchmark.reference && { reference: benchmark.reference }) },
  };
}

function searchWork(benchmark: Benchmark, base: RunBase, selection: Extract<RunRequest, { command: "search" }>["tasks"]): Work {
  const { ids, optimization } = searchTaskIds(benchmark, selection);
  const tasks = ids.map((id) => searchTask(benchmark, id));
  return {
    kind: "search",
    configuration: { command: "search", ...base, search: optimization, tasks: Object.fromEntries(tasks.map((task) => [task.id, describeTask(task)])) },
    plan: { problem: benchmark.problem, tasks, optimization },
  };
}

/** Where `candidate` comes from and the context change it holds: read from its file, given inline, or selected by a search run. */
async function candidateRecord(candidate: CandidateInput, { repository, runsDir }: Pick<RunOptions, "repository" | "runsDir">): Promise<CandidateRecord> {
  switch (candidate.kind) {
    case "file":
      return { source: relative(repository, candidate.path), contextChange: await loadCandidate(candidate.name, candidate.path) };
    case "inline":
      return { source: "inline", contextChange: candidate.contextChange };
    case "run":
      return { source: `run:${candidate.runId}`, contextChange: (await readSearchCandidate(runsDir, candidate.runId)).contextChange };
  }
}

/** Each candidate of `request` with the context change it holds, by name. */
async function loadCandidates(request: Extract<RunRequest, { command: "compare" }>, options: Pick<RunOptions, "repository" | "runsDir">): Promise<Record<string, CandidateRecord>> {
  const loaded = await Promise.all(request.candidates.map(async (candidate) => [candidate.name, await candidateRecord(candidate, options)] as const));
  return Object.fromEntries(loaded);
}

async function comparisonWork(benchmark: Benchmark, base: RunBase, command: Extract<RunRequest, { command: "pilot" | "compare" }>, { options, plan }: { options: RunOptions; plan: FixturePlanner }): Promise<Work> {
  const ids = selectTaskIds(benchmark, command.tasks);
  // A pilot is a quick look at the baseline; a comparison runs the benchmark's trials per variant.
  const tasks = ids.map((id) => resolveTask(benchmark, id, (task) => command.trials ?? (command.command === "pilot" ? 3 : (task.trialsPerVariant ?? 5))));
  const candidates = command.command === "compare" ? await loadCandidates(command, options) : {};
  const changes = new Map(Object.entries(candidates).map(([name, { contextChange }]) => [name, contextChange]));
  checkCandidatePaths(tasks, changes);
  const holdout = benchmark.holdout?.every((id) => ids.includes(id)) ? benchmark.holdout : undefined;
  const comparison = {
    ...base,
    experiment: { order: "shuffled" as const, acceptance: "higher-than-baseline-and-at-least-target" as const, ...(holdout && { holdout }) },
    tasks: Object.fromEntries(tasks.map((task) => [task.id, describeCompared(task)])),
  };
  return {
    kind: "comparison",
    configuration: command.command === "compare" ? { command: "compare", ...comparison, candidates } : { command: "pilot", ...comparison },
    plan: { tasks: await planTasks(tasks, changes, plan), changes, holdout, resumed: command.resume !== undefined },
  };
}

/**
 * Plans the run before any harness opens or the run directory exists: loads the benchmark and candidates, selects and
 * resolves the tasks, and plans a comparison's fixtures with `plan`.
 */
async function planWork(options: RunOptions, plan: FixturePlanner, effects: RunEffects): Promise<Work> {
  const { benchmark, file } = await loadBenchmark(options.request.benchmark, options.git);
  const base = baseConfiguration(benchmark, relative(options.repository, file), options, effects);
  const { request } = options;
  return request.command === "search" ? searchWork(benchmark, base, request.tasks) : comparisonWork(benchmark, base, request, { options, plan });
}

/** Throws before any session when the harness cannot continue a seeded conversation that a selected task has. */
function refuseSeeds(adapter: HarnessAdapter, kind: HarnessProfile["kind"], tasks: ReadonlyArray<SearchTask>): void {
  const seeded = tasks.flatMap(({ id, execution }) => ((execution.seed?.length ?? 0) > 0 ? [id] : []));
  if (!adapter.supportsSeed && seeded.length > 0) {
    throw new Error(`the ${kind} harness cannot continue a seeded conversation, which ${seeded.join(", ")} need`);
  }
}

function isExisting(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

/** Creates a new run directory under `runs`, drawing another ID when a run started in the same second took this one. */
async function createRunDirectory(runs: string, first: RunId, started: Date, random: () => number): Promise<RunId> {
  let id = first;
  for (let attempt = 1; ; attempt++) {
    try {
      await mkdir(join(runs, id));
      return id;
    } catch (error) {
      if (!isExisting(error) || attempt === 5) {
        throw error;
      }
      id = newRunId(started, random);
    }
  }
}

/** Where a run is recorded: a new directory, or the directory of the run it resumes with that run's record. */
type RunPlace = { kind: "new" } | { kind: "resume"; id: RunId; prior: RunRecord };

/** The place `work` is recorded in, with a resumed run's record checked against `work` before any harness opens. */
async function runPlace(options: RunOptions, work: Work): Promise<RunPlace> {
  const id = options.request.command === "search" ? undefined : options.request.resume;
  if (id === undefined || work.kind !== "comparison") {
    return { kind: "new" };
  }
  const prior = await getRun(options.runsDir, id);
  checkResumable(id, prior, work.configuration);
  return { kind: "resume", id, prior };
}

function withRun<C extends RunConfiguration>(configuration: C, run: C["run"]): C {
  return { ...configuration, run };
}

/** Opens the run's directory, its log and the configuration it records: a new run's, or the resumed run's own. */
async function openRunDirectory(options: RunOptions, work: Work, place: RunPlace, effects: RunEffects & { resources: AsyncDisposableStack }) {
  await mkdir(options.runsDir, { recursive: true });
  const runs = await realpath(options.runsDir);
  const { run } = work.configuration;
  const resumed = place.kind === "resume" ? place.prior.run : { ...run, id: await createRunDirectory(runs, run.id, new Date(run.started), effects.random) };
  const configuration: RunConfiguration = withRun(work.configuration, resumed);
  const out = join(runs, resumed.id);
  const output = pino.destination(join(out, "run.log"));
  effects.resources.defer(() => new Promise<void>((resolve, reject) => {
    output.flush((error) => {
      output.end();
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  }));
  const log = pino({}, pino.multistream([{ stream: effects.progress }, { stream: output }]));
  log.info({ runId: resumed.id, out, resumed: place.kind === "resume" }, place.kind === "resume" ? "run resumed" : "run started");
  return { runs, out, log, configuration };
}

async function sessionsRoot(resources: AsyncDisposableStack): Promise<string> {
  const temporary = await mkdtemp(join(tmpdir(), "evals-sessions-"));
  resources.defer(() => rm(temporary, { recursive: true, force: true }));
  return realpath(temporary);
}

/** How this invocation ended, appended to the earlier invocations, with the totals of every finished one. */
function finishedRecord(configuration: RunConfiguration, invocations: ReadonlyArray<Invocation>, ended: { start: Invocation; finished: string; budget: Budget; stopped: boolean; search?: Extract<RunRecord, { status: "finished" }>["totals"]["search"] }): RunRecord {
  const spentUSD = ended.budget.spent();
  const stop = { spentUSD, stopped: ended.stopped, overBudget: spentUSD > ended.start.budgetUSD };
  const all = [...invocations, { ...ended.start, status: "finished" as const, finished: ended.finished, ...stop }];
  const total = all.reduce((sum, invocation) => sum + (invocation.status === "finished" ? invocation.spentUSD : 0), 0);
  return { ...configuration, status: "finished", finished: ended.finished, invocations: all, totals: { ...stop, spentUSD: total, ...(ended.search && { search: ended.search }) } };
}

/** The run's shared dependencies: its sessions' runner, judge model, fixture planner and pools. */
async function runContext(options: RunOptions & { plan: FixturePlanner }, opened: { runner: RunContext["runner"]; model: RunContext["model"]; log: Logger; root: string }, work: Work, limits: { budget: Budget; concurrency: number; signal: AbortSignal; random: () => number }): Promise<RunContext> {
  return {
    runner: opened.runner, git: options.git, log: opened.log, signal: limits.signal, random: limits.random, budget: limits.budget, model: opened.model,
    // Judge calls get their own slots, so judging overlaps sessions instead of waiting for one.
    sessions: workPool(limits.concurrency), judges: workPool(limits.concurrency),
    sessionTimeoutMs: work.configuration.execution.sessionTimeoutMinutes * 60_000, judgmentTimeoutMs: work.configuration.judgment.judgmentTimeoutMinutes * 60_000,
    plan: options.plan,
    upstreamOf: await prepareUpstreamCopies(options.git, work.plan.tasks.map(({ fixture }) => fixture), opened.root),
  };
}

async function execute(context: RunContext, work: Work, files: RunFiles, optimize: RunEffects["optimize"]) {
  if (work.kind === "search") {
    return runSearch(context, work.plan, files, optimize);
  }
  await runComparison(context, work.plan, files);
  return undefined;
}

/** A run checked and planned before anything opens: its work, the harness adapter it runs on and where it is recorded. */
type PlannedRun = { kind: "planned"; options: RunOptions; plan: FixturePlanner; work: Work; adapter: HarnessAdapter; place: RunPlace };

/** A run whose harness, directory and session runner are open, with the invocation it recorded as started. */
type ActiveRun = {
  kind: "active";
  planned: PlannedRun;
  resources: AsyncDisposableStack;
  models: Awaited<ReturnType<HarnessAdapter["open"]>>;
  runner: RunContext["runner"];
  root: string;
  out: string;
  log: Logger;
  configuration: RunConfiguration;
  start: Invocation;
  invocations: ReadonlyArray<Invocation>;
  budget: Budget;
  stop: AbortController;
};

/** A run whose final record is written, in the runs directory `runs`. */
type FinishedRun = { kind: "finished"; runs: string; record: RunRecord };

/**
 * Plans the request's work and refuses it before any harness opens or the run directory exists: a seeded task the
 * harness cannot continue, or a resumed run it does not match.
 */
async function planRun(options: RunOptions, access: RunAccess, effects: RunEffects): Promise<PlannedRun> {
  const plan = fixturePlanner(options.git);
  const work = await planWork(options, plan, effects);
  const adapter = await harnessAdapter(options.harness.profile, access, effects);
  refuseSeeds(adapter, options.harness.profile.kind, work.plan.tasks);
  return { kind: "planned", options, plan, work, adapter, place: await runPlace(options, work) };
}

/** Opens the run's harness, directory and session runner on `resources`, and records the run as started. */
async function startRun(planned: PlannedRun, resources: AsyncDisposableStack, effects: RunEffects): Promise<ActiveRun> {
  const { options, work, adapter, place } = planned;
  // First in, so OpenCode stops only after every session and call that uses it.
  const models = await adapter.open(options.judge, resources);
  const { runs, out, log, configuration } = await openRunDirectory(options, work, place, { ...effects, resources });
  const root = await sessionsRoot(resources);
  const runner = await models.openSessionRunner({ maxStepsPerSession: configuration.execution.maxStepsPerSession, entrypoint: options.entrypoint, repository: options.repository, runs, sessionsRoot: root, resources });
  const stop = new AbortController();
  resources.defer(effects.onInterrupt(() => stop.abort()));
  const start: Invocation = { status: "started", started: effects.now().toISOString(), budgetUSD: options.request.budgetUSD, concurrency: options.request.concurrency ?? adapter.defaultConcurrency };
  const invocations = place.kind === "resume" ? place.prior.invocations : [];
  await writeRun(out, { ...configuration, status: "started", invocations: [...invocations, start] });
  return { kind: "active", planned, resources, models, runner, root, out, log, configuration, start, invocations, budget: trackBudget(start.budgetUSD, stop.signal), stop };
}

/** Runs the work, releases the session resources, and records how the run ended even when the work throws. */
async function finishRun(active: ActiveRun, effects: RunEffects): Promise<FinishedRun> {
  const { planned: { options, plan, work }, models, runner, root, out, log, budget, stop } = active;
  let search: Awaited<ReturnType<typeof execute>> = undefined;
  let record: RunRecord;
  try {
    const context = await runContext({ ...options, plan }, { runner, model: models.model, log, root }, work, { budget, concurrency: active.start.concurrency, signal: stop.signal, random: effects.random });
    search = await execute(context, work, { out, log, print: effects.print }, effects.optimize);
  } finally {
    try {
      await active.resources.disposeAsync();
    } finally {
      record = finishedRecord(active.configuration, active.invocations, { start: active.start, finished: effects.now().toISOString(), budget, stopped: stop.signal.aborted, ...(search && { search }) });
      await writeRun(out, record);
    }
  }
  return { kind: "finished", runs: dirname(out), record };
}

/** Plans, starts and finishes the request's run, and returns its final record with the result its artifacts hold. */
export async function run(options: RunOptions, access: RunAccess, effects: RunEffects): Promise<RunOutput> {
  const planned = await planRun(options, access, effects);
  await using resources = new AsyncDisposableStack();
  const finished = await finishRun(await startRun(planned, resources, effects), effects);
  return { run: finished.record, result: await readRunResult(finished.runs, finished.record.run.id) };
}
