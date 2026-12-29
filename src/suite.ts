/** Loads a suite module, and selects and resolves the tasks a command runs. */
import { realpath } from "node:fs/promises";
import { z } from "zod";
import type { ExperimentTask } from "./experiment.ts";
import type { Git } from "./fixture.ts";
import { Suite } from "./models.ts";
import type { ContextOptimization, SuiteTask, TaskSelection } from "./models.ts";
import type { SearchTask } from "./search.ts";

const SuiteModule = z.object({
  default: z.function({ input: [z.unknown()], output: z.promise(Suite) }),
});

/** Loads the suite module at `path`, calling its default export with `git`, and returns the suite and the module's real path. */
export async function loadSuite(path: string, git: Git): Promise<{ suite: Suite; file: string }> {
  // The real path, so a suite reached by a symlink is still recorded relative to the repository.
  const file = await realpath(path);
  const { default: load } = SuiteModule.parse(await import(file));
  return { suite: await load(git), file };
}

/** A selected task as a comparison runs it. */
export type ResolvedTask = SearchTask & ExperimentTask;

/**
 * The IDs of the tasks `selection` names: every task, the named ones, the suite's search tasks (those not in its
 * holdout) or its holdout tasks. Throws on an unknown task or a holdout split of a suite without one.
 */
export function selectTaskIds(suite: Suite, selection: TaskSelection): Array<string> {
  const ids = Object.keys(suite.tasks);
  switch (selection.kind) {
    case "all":
      return ids;
    case "only": {
      const unknown = selection.ids.filter((id) => !Object.hasOwn(suite.tasks, id));
      if (unknown.length > 0) {
        throw new Error(`no task ${unknown.join(", ")}; the suite declares ${ids.join(", ")}`);
      }
      return [...new Set(selection.ids)];
    }
    case "split":
      if (selection.split === "search") {
        return ids.filter((id) => !(suite.holdout ?? []).includes(id));
      }
      if (suite.holdout === undefined) {
        throw new Error("--split holdout needs a suite with holdout tasks");
      }
      return [...suite.holdout];
  }
}

/**
 * The tasks `evals search` searches on: the named ones, or every task outside the holdout. Throws when the suite has no
 * search, a named task is a holdout task, or the tasks give fewer than two search examples.
 */
export function searchTaskIds(suite: Suite, selection: Extract<TaskSelection, { kind: "all" | "only" }>): { ids: Array<string>; optimization: ContextOptimization } {
  const optimization = suite.search;
  if (optimization === undefined) {
    throw new Error("the suite has no `search` to run");
  }
  const holdout = suite.holdout ?? [];
  const ids = selectTaskIds(suite, selection.kind === "all" ? { kind: "split", split: "search" } : selection);
  const held = ids.filter((id) => holdout.includes(id));
  if (held.length > 0) {
    throw new Error(`search must not run on holdout task ${held.join(", ")}`);
  }
  if (ids.length * optimization.trialsPerProposal < 2) {
    throw new Error("a search needs at least two examples: searched tasks times trials per proposal");
  }
  return { ids, optimization };
}

/** Task `id` with the suite's fixture when it names none of its own, and the suite's permission rules before its own. */
export function searchTask(suite: Suite, id: string): SearchTask {
  return suiteTask(suite, id).resolved;
}

/** The suite's task `id`, and it resolved as {@link searchTask} describes. */
function suiteTask(suite: Suite, id: string): { task: SuiteTask; resolved: SearchTask } {
  const task = suite.tasks[id];
  if (task === undefined) {
    throw new Error(`no task ${id}`);
  }
  const fixture = task.execution.fixture ?? suite.fixture;
  if (fixture === undefined) {
    throw new Error(`task ${id} has no fixture`);
  }
  const { permissions = [], ...execution } = task.execution;
  return { task, resolved: { id, execution, fixture, permissions: [...(suite.permissions ?? []), ...permissions], judgment: task.judgment } };
}

/** Task `id` as a comparison runs it, with `trialsOf` trials per variant. */
export function resolveTask(suite: Suite, id: string, trialsOf: (task: SuiteTask) => number): ResolvedTask {
  const { task, resolved } = suiteTask(suite, id);
  return { ...resolved, target: task.target, trialsPerVariant: trialsOf(task) };
}
