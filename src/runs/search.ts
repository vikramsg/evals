/**
 * Runs `evals search`: searches for a context change on the selected tasks and, when it selects one, freezes it as a
 * candidate `evals compare` takes, as a context change and as a unified diff. It runs no comparison.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "pino";
import { changePatch } from "../benchmark/candidates.ts";
import { readContext, taskPaths } from "../benchmark/fixture.ts";
import type { FixturePlan, FixturePlanner } from "../benchmark/fixture.ts";
import type { SearchTask } from "../benchmark/index.ts";
import type { Context, ContextOptimization, ContextScore, OptimizationResult, Proposal, RunRecord, Trial, TrialFeedback } from "../models.ts";
import type { Example, optimizeContext, SearchDeps } from "../optimize/index.ts";
import { settleAll } from "../orchestration.ts";
import type { RunOutput } from "./compare.ts";
import { evaluateProposal } from "./experiment.ts";
import type { ExperimentSteps } from "./experiment.ts";
import { timedModelCaller, trialSteps } from "./trials.ts";
import type { RunContext } from "./trials.ts";

type StartingTask = { task: SearchTask; starting: FixturePlan };

export type SearchPlan = {
  /** The benchmark's problem, which the optimizer rewrites the context to address. */
  problem: string;
  tasks: ReadonlyArray<SearchTask>;
  optimization: ContextOptimization;
};

/** `task` with its fixture planned with the starting context. */
async function startingTask(plan: FixturePlanner, task: SearchTask): Promise<StartingTask> {
  return { task, starting: await plan(task.fixture, { withheld: task.execution.withheld, contextChange: null }) };
}

async function prepareSearch(search: SearchPlan, plan: FixturePlanner) {
  const { tasks, optimization } = search;
  const starting = await Promise.all(tasks.map((task) => startingTask(plan, task)));
  const [contexts, ...remaining] = starting.map(({ starting }) => optimization.editablePaths.map((path) => readContext(starting, path)));
  const initial = JSON.stringify(contexts);
  if (contexts === undefined || remaining.some((candidate) => JSON.stringify(candidate) !== initial)) {
    throw new Error(`the editable files must start the same in every searched task: ${starting.map(({ task }) => task.id).join(", ")}`);
  }
  const forbidden = starting.flatMap(({ task, starting }) => taskPaths(starting, task.execution, contexts));
  return { starting, contexts, taskPaths: [...new Set(forbidden)].sort() };
}

/** Each slot's feedback, the first row for a slot listed twice. */
function feedbackBySlot(slots: ReadonlyArray<number>, feedback: ReadonlyArray<TrialFeedback>): Map<number, TrialFeedback> {
  const bySlot = new Map<number, TrialFeedback>();
  for (const [index, slot] of slots.entries()) {
    const row = feedback[index];
    if (row !== undefined && !bySlot.has(slot)) {
      bySlot.set(slot, row);
    }
  }
  return bySlot;
}

/** Prepares one task's search trials and returns what runs them, in the batch that `halt` stops. */
type PrepareSearch<T> = (task: T, slots: ReadonlyArray<number>) => Promise<(halt: AbortController) => Promise<ContextScore>>;

/**
 * Evaluates every task of the batch at once, their trials started in search task order and sharing session slots, and
 * returns scored feedback in the order requested by the optimizer. Once any trial ends without an outcome, the batch
 * starts no more trials or judgments, and its score is incomplete with the cost of everything that ran.
 */
async function evaluateSearchBatch<T extends { task: { id: string } }>(
  tasks: ReadonlyArray<T>,
  examples: ReadonlyArray<Example>,
  prepare: PrepareSearch<T>,
): Promise<ContextScore> {
  const grouped = Map.groupBy(examples, (example) => example.task);
  const batches = tasks.flatMap((entry) => {
    const batch = grouped.get(entry.task.id);
    return batch === undefined ? [] : [{ id: entry.task.id, entry, slots: batch.map(({ slot }) => slot) }];
  });
  const prepared = await settleAll(batches.map(async ({ id, entry, slots }) => ({ id, slots, evaluate: await prepare(entry, slots) })));
  const halt = new AbortController();
  const ran = await settleAll(prepared.map(async ({ id, slots, evaluate }) => ({ id, slots, score: await evaluate(halt) })));
  const costUSD = ran.reduce((sum, { score }) => sum + score.costUSD, 0);
  const errors = ran.flatMap(({ score }) => (score.kind === "incomplete" ? score.errors : []));
  const scored = ran.flatMap(({ id, slots, score }) => (score.kind === "scored" ? [[id, feedbackBySlot(slots, score.feedback)] as const] : []));
  if (scored.length < ran.length) {
    return { kind: "incomplete", errors, costUSD };
  }
  const feedback = new Map(scored);
  return {
    kind: "scored", costUSD,
    feedback: examples.map(({ task, slot }) => {
      const row = feedback.get(task)?.get(slot);
      if (row === undefined) {
        throw new Error(`no feedback for ${task} slot ${slot}`);
      }
      return row;
    }),
  };
}

type SearchEffects = Pick<SearchDeps, "model" | "admit" | "spend"> & {
  plan: FixturePlanner;
  /** Steps for `task`'s trials in one search batch, which `halt` stops starting once it is aborted. */
  steps: (task: SearchTask, directory: string, plan: () => FixturePlan, halt: AbortController) => ExperimentSteps;
  optimize: typeof optimizeContext;
  log: Logger;
};

/** One batch of search trials: their slots, the proposal they run (null for the starting context) and where they write. */
type SearchTrials = { slots: ReadonlyArray<number>; proposal: Proposal | null; directory: string };

/** Plans one task's search trials, returning what runs, judges, scores and records them in a batch. */
async function prepareSearchTask(
  { task, starting }: StartingTask,
  { slots, proposal, directory }: SearchTrials,
  { plan, steps, log }: SearchEffects,
): Promise<(halt: AbortController) => Promise<ContextScore>> {
  const name = proposal?.id ?? "starting";
  const dir = join(directory, `${name}-${task.id}-${slots.join("-")}`);
  await mkdir(dir);
  const fixture = proposal === null ? starting : await plan(task.fixture, { withheld: task.execution.withheld, contextChange: proposal.contextChange });
  const trials = slots.map((slot): Trial => ({
    id: `${task.id}-search-${name}-${slot}`, experimentId: `${task.id}-search`, variant: proposal?.id ?? "baseline", index: slot,
  }));
  return async (halt) => {
    const { score, judged } = await evaluateProposal(task.judgment, trials, steps(task, dir, () => fixture, halt), halt);
    await writeFile(join(dir, "assignment.json"), JSON.stringify({ blindIds: judged.assignment }, null, 2));
    const passed = score.kind === "scored" ? score.feedback.filter((feedback) => feedback.passed).length : null;
    const trialScores = score.kind === "scored" ? score.feedback.map((feedback) => feedback.score) : null;
    log.info({ taskId: task.id, proposalId: name, contextChange: proposal?.contextChange ?? null, slots, passed, trialScores, costUSD: score.costUSD }, score.kind === "scored" ? "proposal scored" : "proposal incomplete");
    return score;
  };
}

/**
 * Searches for a context change and freezes the optimization result before returning it, with the starting contents of
 * the editable files.
 */
async function searchContext(search: SearchPlan, dir: string, effects: SearchEffects): Promise<{ result: OptimizationResult; contexts: ReadonlyArray<Context> }> {
  const prepared = await prepareSearch(search, effects.plan);
  const batches = join(dir, "search");
  await mkdir(batches, { recursive: true });
  const tasks = search.tasks.map(({ id }) => id);
  const result = await effects.optimize(search.optimization, { problem: search.problem, tasks }, prepared.contexts, {
    model: effects.model,
    admit: effects.admit,
    spend: effects.spend,
    taskPaths: prepared.taskPaths,
    evaluate: (proposal, examples) => evaluateSearchBatch(prepared.starting, examples, (task, slots) => prepareSearchTask(task, { slots, proposal, directory: batches }, effects)),
  });
  await writeFile(join(dir, "optimization.json"), JSON.stringify(result, null, 2), { flag: "wx" });
  return { result, contexts: prepared.contexts };
}

type SearchTotals = NonNullable<Extract<RunRecord, { status: "finished" }>["totals"]["search"]>;

/**
 * Runs the search, writing `optimization.json` and, when a change is selected, `candidate.json` and `candidate.patch` in
 * the run's directory, prints its summary and the candidate files, and returns its cost.
 */
export async function runSearch(run: RunContext, plan: SearchPlan, files: RunOutput, optimize: typeof optimizeContext): Promise<SearchTotals> {
  const { result, contexts } = await searchContext(plan, files.out, {
    plan: run.plan, optimize, log: files.log, model: timedModelCaller(run), admit: run.budget.admit, spend: run.budget.spend,
    steps: (task, dir, planOf, halt) => trialSteps(run, task, { dir, planOf, halt }),
  });
  const selected = result.proposals.find(({ proposal }) => proposal.contextChange === result.selectedChange);
  files.log.info({ taskIds: plan.tasks.map(({ id }) => id), proposalId: selected?.proposal.id ?? null, score: selected?.score ?? null, ...result.cost }, selected ? "change selected" : "no change selected");
  let candidate: { json: string; patch: string } | null = null;
  if (result.selectedChange !== null) {
    candidate = { json: join(files.out, "candidate.json"), patch: join(files.out, "candidate.patch") };
    await writeFile(candidate.json, JSON.stringify(result.selectedChange, null, 2), { flag: "wx" });
    await writeFile(candidate.patch, changePatch(contexts, result.selectedChange), { flag: "wx" });
  }
  files.print(JSON.stringify({
    search: { starting: result.starting.score, proposals: result.proposals.map(({ proposal, score }) => ({ id: proposal.id, score })), selected: selected?.proposal.id ?? null },
    candidate,
  }));
  return { ...result.cost, selected: result.selectedChange !== null };
}
