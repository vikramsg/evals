/** Runs the selected tasks of an experiment definition and writes their raw results. */
import { randomInt } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pino } from "pino";
import type { DestinationStream, Logger } from "pino";
import { z } from "zod";
import { writeRun } from "./artifacts.ts";
import { outcomeCostUSD, runTrial } from "./execution.ts";
import { optimizeContext } from "./optimize/index.ts";
import { notCompared, poolHoldout, runExperiment } from "./experiment.ts";
import type { BlindOutcome, ExperimentSteps } from "./experiment.ts";
import { fixturePlanner, prepareUpstreamCopies } from "./fixture.ts";
import type { FixturePlan, FixturePlanner, Git } from "./fixture.ts";
import { caseOf, judgeCaseUnderBudget, judgmentCostUSD, newBlindId, passes } from "./judgment.ts";
import { Definition, RunId } from "./models.ts";
import type {
  Candidate,
  CandidateSelection,
  ContextChange,
  ContextOptimization,
  DefinitionSearch,
  ExperimentResult,
  FixtureSource,
  Judgment,
  OptimizationResult,
  Outcome,
  Rubric,
  RunConfiguration,
  RunRecord,
  RunSelection,
  StopCondition,
  Task,
  Trial,
} from "./models.ts";
import { notStarted, retry, trackBudget } from "./orchestration.ts";
import type { Budget } from "./orchestration.ts";
import type { HarnessAdapter, SessionJob, SessionRunner } from "./environment.ts";
import { harnessAdapter } from "./harness.ts";
import type { RunAccess, SessionEffects } from "./harness.ts";
import type { ModelCaller } from "./model-calls.ts";
import { searchContext } from "./search.ts";
import type { SearchPlan, SearchTask } from "./search.ts";

const DefinitionModule = z.object({
  default: z.function({ input: [z.unknown()], output: z.promise(Definition) }),
});

/** Which candidates a run compares with the baseline: all of each task's, only the named ones, or none. */
export type RunOptions = RunSelection & {
  /** The fixture repository's root. */
  repository: string;
  git: Git;
  /** The directory each run's directory is created in. */
  runsDir: string;
};

type ResolvedTask = Task & { id: string; fixture: FixtureSource };
type RunChoices = Omit<RunSelection, "definition"> & { definitionPath: string };
type RunStart = { started: Date; runtime: RunConfiguration["environment"]["runtime"] };

function selectCandidates(id: string, candidates: Task["execution"]["candidates"], selection: CandidateSelection) {
  switch (selection.kind) {
    case "all":
      return candidates;
    case "baseline-only":
      return {};
    case "named": {
      const selected = Object.entries(candidates).filter(([name]) => selection.names.includes(name));
      if (selected.length === 0) {
        throw new Error(`task ${id} has none of the candidates ${selection.names.join(", ")}; it has ${Object.keys(candidates).join(", ")}`);
      }
      return Object.fromEntries(selected);
    }
  }
}

function selectTasks(definition: Definition, choices: RunChoices): Record<string, ResolvedTask> {
  const selected = Object.entries(definition.tasks).filter(([id]) => choices.only === undefined || id === choices.only);
  if (selected.length === 0) {
    throw new Error(`no task with id ${choices.only}; the definition declares ${Object.keys(definition.tasks).join(", ")}`);
  }
  return Object.fromEntries(selected.map(([id, task]) => [id, {
    id,
    fixture: task.execution.fixture ?? definition.execution.fixture,
    execution: { ...task.execution, candidates: selectCandidates(id, task.execution.candidates, choices.candidates) },
    judgment: task.judgment,
    experiment: { ...task.experiment, trialsPerVariant: choices.trials ?? task.experiment.trialsPerVariant },
  }]));
}

function resolveSharedSearch(search: DefinitionSearch, tasks: Record<string, ResolvedTask>, only?: string): SearchPlan | undefined {
  const consumers = Object.values(tasks).filter((task) => Object.values(task.execution.candidates).some((candidate) => "search" in candidate));
  if (consumers.length === 0) {
    return undefined;
  }
  const searched = search.tasks.map((id) => {
    const task = tasks[id];
    if (!Object.hasOwn(tasks, id) || task === undefined) {
      throw new Error(`--only ${only} runs a candidate that needs the definition's search, which runs on ${search.tasks.join(", ")}; add --baseline-only, or --candidate naming candidates that do not run it`);
    }
    return task;
  });
  const otherConsumers = consumers.filter(({ id }) => !search.tasks.includes(id));
  return { tasks: searched, otherConsumers, optimization: search.optimization };
}

/** The IDs of the checks in `checks` that `keep` holds for. */
function checkIds(checks: Rubric["checks"], keep: (check: Rubric["checks"][number]) => boolean): Array<string> {
  return checks.filter(keep).map((check) => check.id);
}

function describeTask(task: ResolvedTask): RunConfiguration["tasks"][string] {
  const all = task.judgment.checks;
  const checks = {
    required: checkIds(all, (check) => check.required),
    reported: checkIds(all, (check) => !check.required),
    precision: checkIds(all, (check) => check.kind === "precision"),
    recall: checkIds(all, (check) => check.kind === "recall"),
  };
  return { execution: task.execution, judgment: { checks }, experiment: task.experiment };
}

/** The tasks a run selected, with the definition's search and holdout when the selection runs them. */
type RunSelected = { tasks: Record<string, ResolvedTask>; search: DefinitionSearch | undefined; holdout: Definition["holdout"] };

function describeRun(
  definition: Definition,
  { tasks, search, holdout }: RunSelected,
  options: RunChoices,
  { context, adapter }: { context: RunStart; adapter: HarnessAdapter },
): RunConfiguration {
  const started = context.started.toISOString();
  const { reference } = definition.judgment;
  const { model } = definition.environment;
  const { harness, fixture } = definition.execution;
  return {
    // The run ID is the UTC start time to the second, such as 2026-12-12T170544Z.
    run: { id: RunId.parse(`${started.slice(0, 19).replaceAll(":", "")}Z`), started, definition: { path: options.definitionPath } },
    problem: definition.problem,
    environment: { runtime: context.runtime, model },
    // Each model step is one request, and each agy tool call one step; 200 bounds a looping session well above the steps a task needs.
    execution: { harness, sessionTimeoutMinutes: 30, maxStepsPerSession: 200, fixture },
    judgment: { judgmentTimeoutMinutes: 15, judgmentsPerOutcome: 1, ...(reference && { reference }) },
    experiment: {
      orchestration: { concurrency: options.concurrency ?? adapter.defaultConcurrency, order: "shuffled", budgetUSD: options.budgetUSD },
      acceptance: "higher-than-baseline-and-at-least-target",
      ...(search && { search }),
      ...(holdout && { holdout }),
    },
    tasks: Object.fromEntries(Object.values(tasks).map((task) => [task.id, describeTask(task)])),
  };
}

/** Resolves selected work for the definition's harness, through `adapter`, before any trials or credential lookups start. */
export function resolveRun(definition: Definition, options: RunChoices, context: RunStart, adapter: HarnessAdapter) {
  const tasks = selectTasks(definition, options);
  const { harness } = definition.execution;
  const seeded = Object.values(tasks).filter((task) => (task.execution.seed?.length ?? 0) > 0).map(({ id }) => id);
  if (!adapter.supportsSeed && seeded.length > 0) {
    throw new Error(`the ${harness.kind} harness cannot continue a seeded conversation, which ${seeded.join(", ")} need`);
  }
  const shared = definition.search && resolveSharedSearch(definition.search, tasks, options.only);
  const holdout = definition.holdout?.every((id) => Object.hasOwn(tasks, id)) ? definition.holdout : undefined;
  const configuration = describeRun(definition, { tasks, search: shared && definition.search, holdout }, options, { context, adapter });
  return { tasks, shared, configuration };
}

/** Dependencies shared by a run's trials, judgments and optimizer calls. */
type RunContext = {
  runner: SessionRunner;
  git: Git;
  /** The run's model, for judge and optimizer calls. */
  model: ModelCaller;
  sessionTimeoutMs: number;
  judgmentTimeoutMs: number;
  /** What fills a task session's upstream directory for `fixture`; undefined when it has no upstream repositories. */
  upstreamOf: (fixture: FixtureSource) => SessionJob["upstream"];
  signal: AbortSignal;
  budget: Budget;
  concurrency: number;
  log: Logger;
  random: ExperimentSteps["random"];
};

/** A judgment's verdict for the progress log. */
function verdictLabel(rubric: Rubric, judgment: Judgment): "passed" | "failed" | "error" {
  switch (judgment.kind) {
    case "scored":
      return passes(rubric, judgment) ? "passed" : "failed";
    case "error":
      return "error";
    default:
      return judgment satisfies never;
  }
}

/**
 * The context change a candidate compares. A given change is used as is; an optimization runs `search`, which must
 * have frozen its result before it returns, and its selected change is used; a candidate that runs its definition's
 * search takes `shared`, that search's selected change. Null when the search selected no change that beat the starting
 * context, so there is nothing to compare.
 */
export async function candidateChange(
  candidate: Candidate,
  search: (optimization: ContextOptimization) => Promise<OptimizationResult>,
  shared: ContextChange | null,
): Promise<ContextChange | null> {
  if ("contextChange" in candidate) {
    return candidate.contextChange;
  }
  if ("search" in candidate) {
    return shared;
  }
  return (await search(candidate.optimization)).selectedChange;
}

function trialAttempt(run: RunContext, task: SearchTask, planOf: (trial: Trial) => FixturePlan) {
  const upstream = run.upstreamOf(task.fixture);
  const stopCondition: StopCondition = task.execution.stopCondition ?? { kind: "completion" };
  return async (trial: Trial): Promise<Outcome> => {
    if (!run.budget.admit()) {
      return { kind: "error", trialId: trial.id, error: notStarted };
    }
    run.log.info({ trialId: trial.id }, "trial started");
    const job = {
      ...task.execution,
      stopCondition,
      plan: planOf(trial),
      ...(upstream && { upstream }),
      timeoutMs: run.sessionTimeoutMs,
    };
    let retriedCostUSD = 0;
    const { outcome } = await retry(async () => {
      const ended = await runTrial(run, trial, job, run.signal);
      // Spent as each attempt ends, so a failed session's cost counts before the budget admits another.
      run.budget.spend(outcomeCostUSD(ended.outcome));
      return ended;
    }, {
      // Long runs meet transient upstream API and rate-limit failures that fail fresh sessions and clear seconds later.
      attempts: 2,
      shouldRetry: ({ retryable }) => retryable && run.budget.admit(),
      onRetry: ({ outcome }) => {
        retriedCostUSD += outcomeCostUSD(outcome);
        run.log.info({ trialId: trial.id, ...(outcome.kind === "error" && { error: outcome.error }), costUSD: outcomeCostUSD(outcome) }, "trial retrying");
      },
    });
    // The trial's outcome costs all its sessions, as a search's cost sums its trials' outcomes; each was already spent.
    if (retriedCostUSD === 0) {
      return outcome;
    }
    return outcome.kind === "captured"
      ? { ...outcome, session: { ...outcome.session, costUSD: outcome.session.costUSD + retriedCostUSD } }
      : { ...outcome, costUSD: (outcome.costUSD ?? 0) + retriedCostUSD };
  };
}

/** Logs how a trial ended; its sessions' costs were spent as they ended. */
function recordTrial(run: RunContext, outcome: Outcome): void {
  const { trialId } = outcome;
  switch (outcome.kind) {
    case "captured":
      run.log.info({ trialId, costUSD: outcome.session.costUSD, end: outcome.session.end.kind }, "trial finished");
      break;
    case "error":
      run.log.info({ trialId, error: outcome.error, costUSD: outcome.costUSD }, "trial errored");
      break;
  }
}

async function judgeTrial(run: RunContext, task: SearchTask, blindId: string, outcome: BlindOutcome): Promise<Judgment> {
  const judgment = await judgeCaseUnderBudget(run.model, blindId, caseOf(task.judgment, task.execution.outcome, outcome), {
    timeoutMs: run.judgmentTimeoutMs, signal: run.signal, budget: run.budget,
  });
  const costUSD = judgmentCostUSD(judgment);
  // The blind ID and verdict only: a trial ID or variant would unblind the judgment.
  run.log.info({ blindId, verdict: verdictLabel(task.judgment, judgment), costUSD }, "judgment recorded");
  return judgment;
}

function trialSteps(run: RunContext, task: SearchTask, dir: string, planOf: (trial: Trial) => FixturePlan): ExperimentSteps {
  const attempt = trialAttempt(run, task, planOf);
  return {
    concurrency: run.concurrency,
    random: run.random,
    blindId: newBlindId,
    runTrial: async (trial) => {
      const outcome = await attempt(trial);
      recordTrial(run, outcome);
      await writeFile(join(dir, `outcome-${trial.id}.json`), JSON.stringify(outcome, null, 2));
      return outcome;
    },
    judge: (blindId, outcome) => judgeTrial(run, task, blindId, outcome),
    freeze: (judgments) => writeFile(join(dir, "judgments.json"), JSON.stringify(judgments, null, 2), { flag: "wx" }),
  };
}

type SearchTotals = NonNullable<RunRecord["totals"]["searches"]>;
type SearchLabel = { taskIds: ReadonlyArray<string> } | { taskId: string; candidate: string };
type RunFiles = { out: string; log: Logger; print: (line: string) => void; searches: SearchTotals };

type Comparison = { kind: "baseline-only" }
  | { kind: "compare"; changes: ReadonlyMap<string, ContextChange>; skipped: ReadonlyArray<string> }
  | { kind: "skip"; skipped: ReadonlyArray<string> };

type RunSearch = (key: string, search: SearchPlan, label: SearchLabel) => Promise<OptimizationResult>;

/** The run's model, with each call stopped when the run stops or after the judgment timeout. */
function timedModelCaller(run: RunContext): ModelCaller {
  return (prompt, signal) => run.model(prompt, AbortSignal.any([run.signal, AbortSignal.timeout(run.judgmentTimeoutMs), ...(signal ? [signal] : [])]));
}

function searchForRun(run: RunContext, files: RunFiles, plan: FixturePlanner, optimize: typeof optimizeContext): RunSearch {
  const timedModel = timedModelCaller(run);
  return async (key, search, label) => {
    const result = await searchContext(search, join(files.out, key), {
      plan, optimize, log: files.log, model: timedModel, admit: run.budget.admit, spend: run.budget.spend,
      steps: (task, dir, planOf) => trialSteps(run, task, dir, planOf),
    });
    files.searches[key] = { ...result.cost, selected: result.selectedChange !== null };
    const selected = result.proposals.find(({ proposal }) => proposal.contextChange === result.selectedChange);
    files.log.info({ ...label, proposalId: selected?.proposal.id ?? null, score: selected?.score ?? null, ...result.cost }, selected ? "change selected" : "no change selected");
    files.print(JSON.stringify({ search: key, starting: result.starting.score, proposals: result.proposals.map(({ proposal, score }) => ({ id: proposal.id, score })) }));
    return result;
  };
}

async function resolveComparison(task: ResolvedTask, shared: ContextChange | null, search: RunSearch): Promise<Comparison> {
  const candidates = Object.entries(task.execution.candidates);
  if (candidates.length === 0) {
    return { kind: "baseline-only" };
  }
  const changes = new Map<string, ContextChange>();
  const skipped: Array<string> = [];
  for (const [name, candidate] of candidates) {
    const change = await candidateChange(candidate, (optimization) => search(
      `${task.id}/${name}`, { tasks: [task], otherConsumers: [], optimization }, { taskId: task.id, candidate: name },
    ), shared);
    if (change === null) {
      skipped.push(name);
    } else {
      changes.set(name, change);
    }
  }
  return changes.size === 0 ? { kind: "skip", skipped } : { kind: "compare", changes, skipped };
}

async function comparisonFixtures(
  task: ResolvedTask,
  comparison: Exclude<Comparison, { kind: "skip" }>,
  plan: FixturePlanner,
) {
  const { withheld } = task.execution;
  const baseline = await plan(task.fixture, { withheld, contextChange: null });
  const plans = new Map<string, FixturePlan>();
  if (comparison.kind === "compare") {
    for (const [name, contextChange] of comparison.changes) {
      plans.set(name, await plan(task.fixture, { withheld, contextChange }));
    }
  }
  return {
    names: [...plans.keys()],
    planOf: (trial: Trial): FixturePlan => {
      if (trial.variant === "baseline") {
        return baseline;
      }
      const fixture = plans.get(trial.variant);
      if (fixture === undefined) {
        throw new Error(`no plan for ${trial.variant}`);
      }
      return fixture;
    },
  };
}

async function compareTask(run: RunContext, task: ResolvedTask, comparison: Comparison, { dir, plan }: { dir: string; plan: FixturePlanner }): Promise<ExperimentResult> {
  const skipped = comparison.kind === "baseline-only" ? [] : comparison.skipped;
  const notRun = Object.fromEntries(skipped.map((name) => [name, notCompared]));
  if (comparison.kind === "skip") {
    return { experimentId: task.id, target: task.experiment.target, baseline: { trials: 0, scored: 0, passes: 0, passRate: null, checks: {} }, candidates: notRun };
  }
  const { names, planOf } = await comparisonFixtures(task, comparison, plan);
  const ran = await runExperiment(task.id, task, names, trialSteps(run, task, dir, planOf));
  await writeFile(join(dir, "assignment.json"), JSON.stringify({ order: ran.order, blindIds: ran.assignment }, null, 2));
  return { ...ran.result, candidates: { ...ran.result.candidates, ...notRun } };
}

/** What comparing a run's tasks writes to, searches with, plans fixtures with, and reads the spend from. */
type ComparisonEffects = { files: RunFiles; search: RunSearch; plan: FixturePlanner; spent: () => number };

async function compareTasks(run: RunContext, tasks: ReadonlyArray<ResolvedTask>, shared: ContextChange | null, { files, search, plan, spent }: ComparisonEffects) {
  const results = new Map<string, ExperimentResult>();
  for (const task of tasks) {
    const dir = join(files.out, task.id);
    await mkdir(dir);
    const comparison = await resolveComparison(task, shared, search);
    const result = await compareTask(run, task, comparison, { dir, plan });
    await writeFile(join(dir, "result.json"), JSON.stringify(result, null, 2));
    const decisions = Object.fromEntries(Object.entries(result.candidates).map(([name, candidate]) => [name, { decision: candidate.decision, passRate: candidate.passRate }]));
    files.log.info({ taskId: task.id, baselinePassRate: result.baseline.passRate, candidates: decisions, spentUSD: spent() }, "comparison decided");
    results.set(task.id, result);
    files.print(JSON.stringify(result));
  }
  return results;
}

async function recordHoldout(holdout: ReadonlyArray<string>, results: ReadonlyMap<string, ExperimentResult>, files: RunFiles, spentUSD: number) {
  const pooled = poolHoldout(holdout, results);
  await writeFile(join(files.out, "holdout.json"), JSON.stringify(pooled, null, 2));
  files.log.info({ taskIds: holdout, baselinePasses: pooled.baseline.passes, candidates: pooled.candidates, spentUSD }, "holdout decided");
  files.print(JSON.stringify({ holdout: pooled }));
}

export type RunEffects = SessionEffects & {
  optimize: typeof optimizeContext;
  now(): Date;
  random: () => number;
  onInterrupt(interrupt: () => void): () => void;
  progress: DestinationStream;
  /** Prints one line of the run's results. */
  print: (line: string) => void;
};

/** This process's run effects, with `session` as its sessions' host effects and `print` printing result lines. */
export function processRunEffects(session: SessionEffects, print: (line: string) => void): RunEffects {
  return {
    ...session, optimize: optimizeContext, now: () => new Date(), progress: pino.destination(2), print,
    random: () => randomInt(2 ** 32) / 2 ** 32,
    onInterrupt: (interrupt) => {
      process.once("SIGINT", interrupt);
      return () => { process.off("SIGINT", interrupt); };
    },
  };
}

async function loadDefinition(options: RunOptions, access: RunAccess, effects: RunEffects) {
  // Use the real path so a definition reached by symlink is still recorded relative to the repository.
  const file = await realpath(options.definition);
  const { default: load } = DefinitionModule.parse(await import(file));
  const definition = await load(options.git);
  const adapter = await harnessAdapter(definition.execution.harness, access, effects);
  const resolved = resolveRun(definition, { ...options, definitionPath: relative(options.repository, file) }, {
    started: effects.now(), runtime: { platform: process.platform, node: process.versions.node },
  }, adapter);
  return { ...resolved, adapter };
}

async function prepareRunDirectory(runsDir: string, id: RunId, resources: AsyncDisposableStack, progress: DestinationStream) {
  await mkdir(runsDir, { recursive: true });
  const runs = await realpath(runsDir);
  const out = join(runs, id);
  // A second run started in the same second must not write into this run's directory.
  await mkdir(out);
  const output = pino.destination(join(out, "run.log"));
  resources.defer(() => new Promise<void>((resolve, reject) => {
    output.flush((error) => {
      output.end();
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  }));
  const log = pino({}, pino.multistream([{ stream: progress }, { stream: output }]));
  log.info({ runId: id, out }, "run started");
  return { runs, out, log };
}

async function sessionsRoot(resources: AsyncDisposableStack): Promise<string> {
  const temporary = await mkdtemp(join(tmpdir(), "evals-sessions-"));
  resources.defer(() => rm(temporary, { recursive: true, force: true }));
  return realpath(temporary);
}

/** Runs each selected task and publishes the run record after session resources are released. */
export async function run(options: RunOptions, access: RunAccess, entrypoint: string, effects: RunEffects): Promise<void> {
  const { tasks, shared, configuration, adapter } = await loadDefinition(options, access, effects);
  const { sessionTimeoutMinutes, maxStepsPerSession } = configuration.execution;

  await using resources = new AsyncDisposableStack();
  // First in, so OpenCode stops only after every session and call that uses it.
  const models = await adapter.open(configuration.environment.model, resources);
  const { runs, out, log } = await prepareRunDirectory(options.runsDir, configuration.run.id, resources, effects.progress);
  const root = await sessionsRoot(resources);
  const runner = await models.openSessionRunner({ maxStepsPerSession, entrypoint, repository: options.repository, runs, sessionsRoot: root, resources });
  const stop = new AbortController();
  resources.defer(effects.onInterrupt(() => stop.abort()));
  const { budgetUSD, concurrency } = configuration.experiment.orchestration;
  const budget = trackBudget(budgetUSD, stop.signal);
  const files: RunFiles = { out, log, print: effects.print, searches: {} };

  try {
    const selected = Object.values(tasks);
    const context: RunContext = {
      runner, git: options.git, log, concurrency, signal: stop.signal, random: effects.random,
      budget, model: models.model,
      sessionTimeoutMs: sessionTimeoutMinutes * 60_000, judgmentTimeoutMs: configuration.judgment.judgmentTimeoutMinutes * 60_000,
      upstreamOf: await prepareUpstreamCopies(options.git, selected.map(({ fixture }) => fixture), root),
    };
    const plan = fixturePlanner(options.git);
    const search = searchForRun(context, files, plan, effects.optimize);
    const change = shared === undefined ? null : (await search("shared-search", shared, { taskIds: shared.tasks.map(({ id }) => id) })).selectedChange;
    const results = await compareTasks(context, selected, change, { files, search, plan, spent: budget.spent });
    const { holdout } = configuration.experiment;
    if (holdout !== undefined) {
      await recordHoldout(holdout, results, files, budget.spent());
    }
  } finally {
    try {
      await resources.disposeAsync();
    } finally {
      const spentUSD = budget.spent();
      await writeRun(out, {
        ...configuration,
        run: { ...configuration.run, finished: effects.now().toISOString() },
        totals: { spentUSD, stopped: stop.signal.aborted, overBudget: spentUSD > budgetUSD, ...(Object.keys(files.searches).length > 0 && { searches: files.searches }) },
      });
    }
  }
}
