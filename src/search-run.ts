/**
 * Runs `evals search`: searches for a context change on the selected tasks and, when it selects one, freezes it as a
 * candidate `evals compare` takes, as a context change and as a unified diff. It runs no comparison.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { changePatch } from "./candidates.ts";
import type { RunOutput } from "./compare.ts";
import type { ContextOptimization, RunRecord } from "./models.ts";
import type { optimizeContext } from "./optimize/index.ts";
import { searchContext } from "./search.ts";
import type { SearchTask } from "./search.ts";
import { timedModelCaller, trialSteps } from "./trials.ts";
import type { RunContext } from "./trials.ts";

/** What a search runs: the suite's problem, the tasks it searches on and how. */
export type SearchRunPlan = { problem: string; tasks: ReadonlyArray<SearchTask>; optimization: ContextOptimization };

type SearchTotals = NonNullable<Extract<RunRecord, { status: "finished" }>["totals"]["search"]>;

/**
 * Runs the search, writing `optimization.json` and, when a change is selected, `candidate.json` and `candidate.patch` in
 * the run's directory, prints its summary and the candidate files, and returns its cost.
 */
export async function runSearch(run: RunContext, plan: SearchRunPlan, files: RunOutput, optimize: typeof optimizeContext): Promise<SearchTotals> {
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
