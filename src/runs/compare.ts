/**
 * Runs a pilot or a comparison: each selected task's baseline and candidate trials, all tasks at once in the run's
 * session slots, each task's result recorded as soon as it ends, then the pooled holdout decision.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "pino";
import { experimentTrials, poolHoldout, runExperiment } from "./experiment.ts";
import type { FixturePlan, FixturePlanner } from "../benchmark/fixture.ts";
import type { ContextChange, ExperimentResult, Trial } from "../models.ts";
import { settleAll } from "../orchestration.ts";
import { freshTask, resumeTask } from "./resume.ts";
import type { TaskState } from "./resume.ts";
import type { ResolvedTask } from "../benchmark/index.ts";
import { trialSteps } from "./trials.ts";
import type { RunContext } from "./trials.ts";

/** Where a run writes: its directory, its log and the result lines it prints. */
export type RunOutput = { out: string; log: Logger; print: (line: string) => void };

/** A selected task with the fixture each of its trials runs on. */
type PlannedTask = ResolvedTask & { planOf: (trial: Trial) => FixturePlan };

/** What a pilot or comparison runs: its planned tasks, each candidate's context change, its holdout, and whether it resumes. */
export type ComparisonPlan = {
  tasks: ReadonlyArray<PlannedTask>;
  changes: ReadonlyMap<string, ContextChange>;
  holdout: ReadonlyArray<string> | undefined;
  resumed: boolean;
};

/**
 * Throws, naming them, when a candidate edits a selected task's withheld or outcome files: the agent must not be given
 * a file the task withholds, nor a head start on the outcome it is scored on.
 */
export function checkCandidatePaths(tasks: ReadonlyArray<ResolvedTask>, changes: ReadonlyMap<string, ContextChange>): void {
  const clashes = [...changes].flatMap(([name, change]) => tasks.flatMap(({ id, execution }) => {
    const forbidden = new Set([...execution.withheld, ...(execution.outcome.paths ?? [])]);
    return change.edits.filter((edit) => forbidden.has(edit.path)).map((edit) => `candidate ${name} edits ${edit.path}, a withheld or outcome file of task ${id}`);
  }));
  if (clashes.length > 0) {
    throw new Error(clashes.join("\n"));
  }
}

/** The fixture each trial of `task` runs on: the baseline's, or its candidate's with the candidate's change applied. */
async function taskFixtures(task: ResolvedTask, changes: ReadonlyMap<string, ContextChange>, plan: FixturePlanner): Promise<(trial: Trial) => FixturePlan> {
  const { withheld } = task.execution;
  const plans = new Map<string, FixturePlan>([["baseline", await plan(task.fixture, { withheld, contextChange: null })]]);
  for (const [name, contextChange] of changes) {
    plans.set(name, await plan(task.fixture, { withheld, contextChange }));
  }
  return (trial) => {
    const fixture = plans.get(trial.variant);
    if (fixture === undefined) {
      throw new Error(`no plan for ${trial.variant}`);
    }
    return fixture;
  };
}

/**
 * Each task with the fixture each of its trials runs on, planned before any harness opens so that a candidate whose
 * edits do not apply fails before anything runs.
 */
export async function planTasks(tasks: ReadonlyArray<ResolvedTask>, changes: ReadonlyMap<string, ContextChange>, plan: FixturePlanner): Promise<Array<PlannedTask>> {
  return Promise.all(tasks.map(async (task) => ({ ...task, planOf: await taskFixtures(task, changes, plan) })));
}

type TaskRun = { task: PlannedTask; state: TaskState };

/** Runs one task's experiment unless it is already complete, then writes, logs and prints its result. */
async function compareAndRecord(run: RunContext, { task, state }: TaskRun, files: RunOutput, names: ReadonlyArray<string>): Promise<ExperimentResult> {
  if (state.kind === "complete") {
    files.log.info({ taskId: task.id }, "task already complete");
    return state.result;
  }
  const dir = join(files.out, task.id);
  const ran = await runExperiment(task.id, task, { candidates: names, preserved: state.preserved }, trialSteps(run, task, { dir, planOf: task.planOf }));
  await writeFile(join(dir, "assignment.json"), JSON.stringify({ order: ran.order, blindIds: ran.assignment }, null, 2));
  await writeFile(join(dir, "result.json"), JSON.stringify(ran.result, null, 2));
  const decisions = Object.fromEntries(Object.entries(ran.result.candidates).map(([name, candidate]) => [name, { decision: candidate.decision, passRate: candidate.passRate }]));
  files.log.info({ taskId: task.id, baselinePassRate: ran.result.baseline.passRate, candidates: decisions, spentUSD: run.budget.spent() }, "comparison decided");
  files.print(JSON.stringify(ran.result));
  return ran.result;
}

/** Each task with its state read and its directory made, before any session starts, so the tasks' trials queue for session slots in the benchmark's task order. */
async function prepareTasks(plan: ComparisonPlan, out: string): Promise<Array<TaskRun>> {
  const names = [...plan.changes.keys()];
  return Promise.all(plan.tasks.map(async (task) => {
    const dir = join(out, task.id);
    const state = plan.resumed ? await resumeTask(dir, experimentTrials(task.id, task.trialsPerVariant, names).map(({ id }) => id)) : freshTask;
    await mkdir(dir, { recursive: true });
    return { task, state };
  }));
}

/**
 * Compares every task of `plan` at once, their trials sharing the run's session slots, and records each result as soon
 * as its task ends, then the holdout's pooled decision. A task that fails stops the run's queued sessions and judgments
 * from starting; the others' running work finishes before this rejects.
 */
export async function runComparison(run: RunContext, plan: ComparisonPlan, files: RunOutput): Promise<void> {
  const names = [...plan.changes.keys()];
  const prepared = await prepareTasks(plan, files.out);
  const results = new Map(await settleAll(prepared.map(async (task) => {
    try {
      return [task.task.id, await compareAndRecord(run, task, files, names)] as const;
    } catch (error) {
      run.sessions.close(error);
      run.judges.close(error);
      throw error;
    }
  })));
  if (plan.holdout !== undefined) {
    const pooled = poolHoldout(plan.holdout, results);
    await writeFile(join(files.out, "holdout.json"), JSON.stringify(pooled, null, 2));
    files.log.info({ taskIds: plan.holdout, baselinePasses: pooled.baseline.passes, candidates: pooled.candidates, spentUSD: run.budget.spent() }, "holdout decided");
    files.print(JSON.stringify({ holdout: pooled }));
  }
}
