/**
 * A run directory's artifacts: the run record it publishes, and everything inspection and `--resume` read back from it,
 * each read without following links outside the directory it is read from.
 */
import { readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { safeParseJson } from "../json.ts";
import { ContextChange, ExperimentResult, HoldoutResult, Judgment, OptimizationResult, Outcome, RunId, RunRecord } from "../models.ts";
import type { RunResult, RunSummary, SearchCandidate, Trial, TrialState } from "../models.ts";
import { experimentTrials } from "./experiment.ts";

/** Publishes the record whole, so inspection cannot read a partial JSON file. */
export async function writeRun(directory: string, run: RunRecord): Promise<void> {
  const temporary = join(directory, ".run.json.tmp");
  try {
    await writeFile(temporary, JSON.stringify(run, null, 2));
    await rename(temporary, join(directory, "run.json"));
  } finally {
    await rm(temporary, { force: true });
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** The text of the artifact at `path` under the canonical directory `root`; undefined when it does not exist. */
async function readArtifactText(root: string, path: string): Promise<string | undefined> {
  try {
    const file = await realpath(join(root, path));
    const location = relative(root, file);
    if (location === ".." || location.startsWith(`..${sep}`) || isAbsolute(location)) {
      throw new Error(`artifact is outside the runs directory: ${path}`);
    }
    return await readFile(file, "utf8");
  } catch (error) {
    if (!isMissing(error)) {
      throw error;
    }
    return undefined;
  }
}

/** The artifact at `path` under `root` parsed with `schema`; undefined when it does not exist. Throws, naming it, when it does not parse. */
async function readArtifact<T>(root: string, path: string, schema: z.ZodType<T>): Promise<T | undefined> {
  const text = await readArtifactText(root, path);
  if (text === undefined) {
    return undefined;
  }
  const parsed = safeParseJson(text, schema);
  switch (parsed.kind) {
    case "ok":
      return parsed.data;
    case "json":
      throw new Error(`invalid artifact ${join(root, path)}: ${parsed.error.message}`, { cause: parsed.error });
    case "schema":
      throw new Error(`invalid artifact ${join(root, path)}:\n${z.prettifyError(parsed.error)}`);
  }
}

export async function listRuns(directory: string): Promise<Array<RunSummary>> {
  try {
    const root = await realpath(directory);
    const entries = await readdir(root, { withFileTypes: true });
    const runs: Array<RunSummary> = [];
    for (const entry of entries) {
      const id = RunId.safeParse(entry.name);
      if (!entry.isDirectory() || !id.success) {
        continue;
      }
      const artifact = await readArtifact(root, join(id.data, "run.json"), RunRecord);
      if (artifact !== undefined) {
        runs.push({ ...artifact.run, command: artifact.command, status: artifact.status });
      }
    }
    return runs.sort((a, b) => b.started.localeCompare(a.started));
  } catch (error) {
    if (!isMissing(error)) {
      throw error;
    }
    return [];
  }
}

async function requireRun(root: string, id: RunId): Promise<RunRecord> {
  const artifact = await readArtifact(root, join(id, "run.json"), RunRecord);
  if (artifact === undefined) {
    throw new Error(`no recorded run ${id} in ${root}`);
  }
  return artifact;
}

/** The record of run `id` in the runs directory `directory`. Throws when it has none. */
export async function getRun(directory: string, id: RunId): Promise<RunRecord> {
  return requireRun(await realpath(directory), id);
}

async function searchResult(root: string, id: RunId): Promise<Extract<RunResult, { kind: "search" }>> {
  const optimization = await readArtifact(root, join(id, "optimization.json"), OptimizationResult);
  const selected = await readArtifactText(root, join(id, "candidate.json"));
  return {
    kind: "search",
    optimization: optimization ?? null,
    candidate: selected === undefined ? null : { json: join(root, id, "candidate.json"), patch: join(root, id, "candidate.patch") },
  };
}

/** What run `id` produced so far: each task's result and the holdout's for a pilot or comparison, the optimization and candidate files for a search. */
export async function readRunResult(directory: string, id: RunId): Promise<RunResult> {
  const root = await realpath(directory);
  const run = await requireRun(root, id);
  if (run.command === "search") {
    return searchResult(root, id);
  }
  const tasks: Array<[string, ExperimentResult]> = [];
  for (const task of Object.keys(run.tasks)) {
    const artifact = await readTaskResult(root, join(id, task));
    if (artifact !== undefined) {
      tasks.push([task, artifact]);
    }
  }
  const holdout = await readArtifact(root, join(id, "holdout.json"), HoldoutResult);
  return { kind: "comparison", tasks: Object.fromEntries(tasks), holdout: holdout ?? null };
}

/** The candidate search run `id` selected. Throws when the run is not a search or selected none. */
export async function readSearchCandidate(directory: string, id: RunId): Promise<SearchCandidate> {
  const root = await realpath(directory);
  const run = await requireRun(root, id);
  if (run.command !== "search") {
    throw new Error(`run ${id} is a ${run.command}, not a search`);
  }
  const contextChange = await readArtifact(root, join(id, "candidate.json"), ContextChange);
  const diff = await readArtifactText(root, join(id, "candidate.patch"));
  if (contextChange === undefined || diff === undefined) {
    throw new Error(`search run ${id} selected no candidate`);
  }
  return { json: join(root, id, "candidate.json"), patch: join(root, id, "candidate.patch"), contextChange, diff };
}

/** The result the task in `dir` under the canonical directory `root` recorded; undefined when it has none. */
export async function readTaskResult(root: string, dir: string): Promise<ExperimentResult | undefined> {
  return readArtifact(root, join(dir, "result.json"), ExperimentResult);
}

const RecordedJudgment = z.object({ blindId: z.string(), judgment: Judgment });

async function readTrialState(root: string, dir: string, { id: trialId, variant }: Trial): Promise<TrialState> {
  const outcome = await readArtifact(root, join(dir, `outcome-${trialId}.json`), Outcome);
  if (outcome === undefined) {
    return { kind: "pending", trialId, variant };
  }
  if (outcome.kind === "error") {
    return { kind: "errored", trialId, variant, outcome };
  }
  const recorded = await readArtifact(root, join(dir, `judgment-${trialId}.json`), RecordedJudgment);
  return recorded?.judgment.kind === "scored"
    ? { kind: "scored", trialId, variant, outcome, blindId: recorded.blindId, judgment: recorded.judgment }
    : { kind: "captured", trialId, variant, outcome };
}

/** The state of each of `trials`, from the outcome and judgment each left in `dir` under the canonical directory `root`. */
export async function readTrialStates(root: string, dir: string, trials: ReadonlyArray<Trial>): Promise<Array<TrialState>> {
  return Promise.all(trials.map((trial) => readTrialState(root, dir, trial)));
}

/** The state of every trial of task `taskId` of pilot or comparison run `id`. */
export async function readTaskTrials(directory: string, id: RunId, taskId: string): Promise<Array<TrialState>> {
  const root = await realpath(directory);
  const run = await requireRun(root, id);
  if (run.command === "search") {
    throw new Error(`run ${id} is a search; its trials are recorded per search batch`);
  }
  const task = run.tasks[taskId];
  if (!Object.hasOwn(run.tasks, taskId) || task === undefined) {
    throw new Error(`run ${id} has no task ${taskId}; it has ${Object.keys(run.tasks).join(", ")}`);
  }
  const candidates = run.command === "compare" ? Object.keys(run.candidates) : [];
  return readTrialStates(root, join(id, taskId), experimentTrials(taskId, task.experiment.trialsPerVariant, candidates));
}
