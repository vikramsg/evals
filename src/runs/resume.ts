/**
 * What earlier invocations of a run left for `--resume`: the run's record, which must describe the same run as the
 * resumed command, and each task's state, complete or with the trials it already captured and judged.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { readTaskResult, readTrialStates } from "./artifacts.ts";
import type { PreservedTrial } from "./experiment.ts";
import { parseJson } from "../json.ts";
import type { ExperimentResult, HarnessProfile, RunConfiguration, RunRecord, Trial, TrialState } from "../models.ts";

/** A run configuration `--resume` can continue: a pilot's or a comparison's. */
export type ComparisonConfiguration = Extract<RunConfiguration, { command: "pilot" | "compare" }>;

const Json = z.json();

/** `value` as plain JSON, so values that serialize alike compare equal. */
function plain(value: unknown): z.infer<typeof Json> {
  return parseJson(JSON.stringify(value) ?? "null", Json);
}

const same = (a: unknown, b: unknown) => isDeepStrictEqual(plain(a), plain(b));

/** What differs between the tasks two configurations select: their IDs, else each differing task, naming its trials per variant when only they differ. */
function taskDifferences(prior: ComparisonConfiguration, current: ComparisonConfiguration): Array<string> {
  if (!same(Object.keys(prior.tasks).sort(), Object.keys(current.tasks).sort())) {
    return ["the selected tasks"];
  }
  return Object.entries(current.tasks).flatMap(([id, task]) => {
    const before = prior.tasks[id];
    if (same(before, task)) {
      return [];
    }
    return [same(before?.experiment.trialsPerVariant, task.experiment.trialsPerVariant) ? `task ${id}` : `the trials per variant of task ${id}`];
  });
}

/** `profile` without its concurrency, which a resumed run may change like `--concurrency`. */
function withoutConcurrency({ concurrency: _, ...profile }: HarnessProfile) {
  return profile;
}

/** Each candidate's context change, by name; none for a pilot. */
const changes = (configuration: ComparisonConfiguration) =>
  configuration.command === "compare" ? Object.fromEntries(Object.entries(configuration.candidates).map(([name, { contextChange }]) => [name, contextChange])) : {};

/**
 * Throws, before anything runs, unless `prior`, the recorded run `id`, is a pilot or comparison that `current` would
 * run alike: the same command, harness, judge, problem, holdout, candidates and selected tasks, each with the same
 * execution, checks, trials per variant and target. The budget and concurrency, the command's or the harness profile's,
 * may differ.
 */
export function checkResumable(id: string, prior: RunRecord, current: ComparisonConfiguration): void {
  if (prior.command === "search") {
    throw new Error(`run ${id} is a search; only pilots and comparisons can be resumed`);
  }
  const differences = [
    ...(prior.command === current.command ? [] : [`the command (it is a ${prior.command})`]),
    ...(same([prior.run.harness, withoutConcurrency(prior.execution.harness)], [current.run.harness, withoutConcurrency(current.execution.harness)]) ? [] : ["the harness"]),
    ...(same(prior.environment.model, current.environment.model) ? [] : ["the judge model"]),
    ...(same([prior.problem, prior.judgment.reference], [current.problem, current.judgment.reference]) ? [] : ["the benchmark's problem or reference"]),
    ...(same(prior.experiment.holdout, current.experiment.holdout) ? [] : ["the holdout"]),
    ...(same(changes(prior), changes(current)) ? [] : ["the candidates"]),
    ...taskDifferences(prior, current),
  ];
  if (differences.length > 0) {
    throw new Error(`cannot resume run ${id}: this command differs from it in ${differences.join(", ")}`);
  }
}

/** A task's state in a resumed run: complete with its result, or the trials earlier invocations captured. */
export type TaskState = { kind: "complete"; result: ExperimentResult } | { kind: "partial"; preserved: ReadonlyMap<string, PreservedTrial> };

/** A task's state in a fresh run: nothing captured yet. */
export const freshTask: TaskState = { kind: "partial", preserved: new Map() };

/** Whether every trial of `result`'s baseline and candidates was captured and scored. */
function isComplete(result: ExperimentResult): boolean {
  return result.baseline.scored === result.baseline.trials
    && Object.values(result.candidates).every((candidate) => candidate.scored === candidate.trials && candidate.decision !== "incomplete");
}

/** The trial `state` keeps: a captured outcome, with its scored judgment if it has one. */
function preservedTrial(state: TrialState): PreservedTrial | undefined {
  switch (state.kind) {
    case "pending":
    case "errored":
      return undefined;
    case "captured":
      return { outcome: state.outcome };
    case "scored":
      return { outcome: state.outcome, judged: { blindId: state.blindId, judgment: state.judgment } };
  }
}

/**
 * The state of the task whose trials are `trials` in its directory `dir` under the canonical run directory `root`. A
 * complete result is kept. Otherwise its result, frozen judgments and assignment are removed, and each captured outcome
 * is kept with its scored judgment, if it has one; a trial without an outcome or with an `error` one runs again.
 */
export async function resumeTask(root: string, dir: string, trials: ReadonlyArray<Trial>): Promise<TaskState> {
  const result = await readTaskResult(root, dir);
  if (result !== undefined && isComplete(result)) {
    return { kind: "complete", result };
  }
  await Promise.all(["result.json", "judgments.json", "assignment.json"].map((name) => rm(join(root, dir, name), { force: true })));
  const states = await readTrialStates(root, dir, trials);
  const preserved = new Map(states.flatMap((state) => {
    const kept = preservedTrial(state);
    return kept ? [[state.trialId, kept] as const] : [];
  }));
  return { kind: "partial", preserved };
}
