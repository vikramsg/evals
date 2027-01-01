/** Loads a benchmark module, and selects and resolves the tasks a command runs. */
import { realpath } from "node:fs/promises";
import { z } from "zod";
import { Benchmark } from "../models.ts";
import type { BenchmarkTask, ContextOptimization, FixtureSource, PermissionRule, Rubric, TaskSelection, TrialExecution } from "../models.ts";
import type { Git } from "./fixture.ts";

/** A selected task as its trials run: its benchmark fixture and permissions resolved. */
export type SearchTask = { id: string; execution: TrialExecution; fixture: FixtureSource; permissions: ReadonlyArray<PermissionRule>; judgment: Rubric };

const BenchmarkModule = z.object({
  default: z.function({ input: [z.unknown()], output: z.promise(Benchmark) }),
});

/** Loads the benchmark module at `path`, calling its default export with `git`, and returns the benchmark and the module's real path. */
export async function loadBenchmark(path: string, git: Git): Promise<{ benchmark: Benchmark; file: string }> {
  // The real path, so a benchmark reached by a symlink is still recorded relative to the repository.
  const file = await realpath(path);
  const { default: load } = BenchmarkModule.parse(await import(file));
  return { benchmark: await load(git), file };
}

/** A selected task as a comparison runs it. */
export type ResolvedTask = SearchTask & { target: number; trialsPerVariant: number };

/**
 * The IDs of the tasks `selection` names: every task, the named ones, the benchmark's search tasks (those not in its
 * holdout) or its holdout tasks. Throws on an unknown task or a holdout split of a benchmark without one.
 */
export function selectTaskIds(benchmark: Benchmark, selection: TaskSelection): Array<string> {
  const ids = Object.keys(benchmark.tasks);
  switch (selection.kind) {
    case "all":
      return ids;
    case "only": {
      const unknown = selection.ids.filter((id) => !Object.hasOwn(benchmark.tasks, id));
      if (unknown.length > 0) {
        throw new Error(`no task ${unknown.join(", ")}; the benchmark declares ${ids.join(", ")}`);
      }
      return [...new Set(selection.ids)];
    }
    case "split":
      if (selection.split === "search") {
        return ids.filter((id) => !(benchmark.holdout ?? []).includes(id));
      }
      if (benchmark.holdout === undefined) {
        throw new Error("--split holdout needs a benchmark with holdout tasks");
      }
      return [...benchmark.holdout];
  }
}

/**
 * The tasks `evals search` searches on: the named ones, or every task outside the holdout. Throws when the benchmark has no
 * search, a named task is a holdout task, or the tasks give fewer than two search examples.
 */
export function searchTaskIds(benchmark: Benchmark, selection: Extract<TaskSelection, { kind: "all" | "only" }>): { ids: Array<string>; optimization: ContextOptimization } {
  const optimization = benchmark.search;
  if (optimization === undefined) {
    throw new Error("the benchmark has no `search` to run");
  }
  const holdout = benchmark.holdout ?? [];
  const ids = selectTaskIds(benchmark, selection.kind === "all" ? { kind: "split", split: "search" } : selection);
  const held = ids.filter((id) => holdout.includes(id));
  if (held.length > 0) {
    throw new Error(`search must not run on holdout task ${held.join(", ")}`);
  }
  if (ids.length * optimization.trialsPerProposal < 2) {
    throw new Error("a search needs at least two examples: searched tasks times trials per proposal");
  }
  return { ids, optimization };
}

/** Task `id` with the benchmark's fixture when it names none of its own, and the benchmark's permission rules before its own. */
export function searchTask(benchmark: Benchmark, id: string): SearchTask {
  return benchmarkTask(benchmark, id).resolved;
}

/** The benchmark's task `id`, and it resolved as {@link searchTask} describes. */
function benchmarkTask(benchmark: Benchmark, id: string): { task: BenchmarkTask; resolved: SearchTask } {
  const task = benchmark.tasks[id];
  if (task === undefined) {
    throw new Error(`no task ${id}`);
  }
  const fixture = task.execution.fixture ?? benchmark.fixture;
  if (fixture === undefined) {
    throw new Error(`task ${id} has no fixture`);
  }
  const { permissions = [], ...execution } = task.execution;
  return { task, resolved: { id, execution, fixture, permissions: [...(benchmark.permissions ?? []), ...permissions], judgment: task.judgment } };
}

/** Task `id` as a comparison runs it, with `trialsOf` trials per variant. */
export function resolveTask(benchmark: Benchmark, id: string, trialsOf: (task: BenchmarkTask) => number): ResolvedTask {
  const { task, resolved } = benchmarkTask(benchmark, id);
  return { ...resolved, target: task.target, trialsPerVariant: trialsOf(task) };
}
