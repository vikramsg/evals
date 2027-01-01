/**
 * What earlier invocations of a run left for `--resume`: the run's record, which must describe the same run as the
 * resumed command, and each task's state, complete or with the trials it already captured and judged.
 */
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { PreservedTrial } from "./experiment.ts";
import { parseJson, safeParseJson } from "../json.ts";
import { ExperimentResult, Judgment, Outcome, RunRecord } from "../models.ts";
import type { HarnessProfile, RunConfiguration } from "../models.ts";

/** A run configuration `--resume` can continue: a pilot's or a comparison's. */
export type ComparisonConfiguration = Extract<RunConfiguration, { command: "pilot" | "compare" }>;

const RecordedJudgment = z.object({ blindId: z.string(), judgment: Judgment });

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** The artifact `file` parsed with `schema`; undefined when it does not exist. Throws, naming it, when it does not parse. */
async function readArtifact<T>(file: string, schema: z.ZodType<T>): Promise<T | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) {
      return undefined;
    }
    throw error;
  }
  const parsed = safeParseJson(text, schema);
  switch (parsed.kind) {
    case "ok":
      return parsed.data;
    case "json":
      throw new Error(`cannot resume from ${file}: ${parsed.error.message}`, { cause: parsed.error });
    case "schema":
      throw new Error(`cannot resume from ${file}:\n${z.prettifyError(parsed.error)}`);
  }
}

/** The record of the run in `out`. Throws when it has none. */
export async function readRunRecord(out: string): Promise<RunRecord> {
  const record = await readArtifact(join(out, "run.json"), RunRecord);
  if (record === undefined) {
    throw new Error(`no recorded run in ${out}`);
  }
  return record;
}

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

/**
 * The state of the task whose trials are `trialIds` in its directory `dir`. A complete result is kept. Otherwise its
 * result, frozen judgments and assignment are removed, and each captured outcome is kept with its scored judgment, if
 * it has one; a trial without an outcome or with an `error` one runs again.
 */
export async function resumeTask(dir: string, trialIds: ReadonlyArray<string>): Promise<TaskState> {
  const result = await readArtifact(join(dir, "result.json"), ExperimentResult);
  if (result !== undefined && isComplete(result)) {
    return { kind: "complete", result };
  }
  await Promise.all(["result.json", "judgments.json", "assignment.json"].map((name) => rm(join(dir, name), { force: true })));
  const preserved = new Map<string, PreservedTrial>();
  for (const trialId of trialIds) {
    const outcome = await readArtifact(join(dir, `outcome-${trialId}.json`), Outcome);
    if (outcome?.kind !== "captured") {
      continue;
    }
    const recorded = await readArtifact(join(dir, `judgment-${trialId}.json`), RecordedJudgment);
    preserved.set(trialId, { outcome, ...(recorded?.judgment.kind === "scored" && { judged: recorded }) });
  }
  return { kind: "partial", preserved };
}
