/**
 * How a run's trials run and are judged: each trial in one of the run's session slots, retried once on a transient
 * session failure, each captured outcome judged blind in one of the run's judge slots, every outcome and judgment
 * written as it ends.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "pino";
import type { SessionRunner } from "./environment.ts";
import { outcomeCostUSD, runTrial } from "./execution.ts";
import type { BlindOutcome, ExperimentSteps } from "./experiment.ts";
import type { FixturePlan, FixturePlanner, Git } from "./fixture.ts";
import { caseOf, judgeCaseUnderBudget, judgmentCostUSD, newBlindId, passes } from "./judgment.ts";
import type { FixtureSource, Judgment, Outcome, Rubric, StopCondition, Trial } from "./models.ts";
import type { ModelCaller } from "./model-calls.ts";
import { notStarted, retry } from "./orchestration.ts";
import type { Budget, WorkPool } from "./orchestration.ts";
import type { SearchTask } from "./search.ts";

/** Dependencies shared by a run's trials, judgments and optimizer calls. */
export type RunContext = {
  runner: SessionRunner;
  git: Git;
  /** The run's model, for judge and optimizer calls. */
  model: ModelCaller;
  sessionTimeoutMs: number;
  judgmentTimeoutMs: number;
  /** What fills a task session's upstream directory for `fixture`; undefined when it has no upstream repositories. */
  upstreamOf: (fixture: FixtureSource) => ((directory: string) => Promise<void>) | undefined;
  /** Plans fixtures, sharing each commit read across the run. */
  plan: FixturePlanner;
  signal: AbortSignal;
  budget: Budget;
  /** The run's sessions, at most its concurrency at once, shared by every task's and search's trials. */
  sessions: WorkPool;
  /** The run's judge calls, at most its concurrency at once, in their own pool so judging never waits for a session slot. */
  judges: WorkPool;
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

/** Why a search trial has no result when another trial of its batch already ended without an outcome. */
const batchHalted = "not started: another trial of its search batch ended without an outcome";

/** Runs `trial`'s session, once more when it fails transiently and the budget admits it, spending each session's cost. */
async function runSessions(run: RunContext, trial: Trial, job: Parameters<typeof runTrial>[2]): Promise<Outcome> {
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
}

/**
 * Runs each trial in one of the run's session slots. A trial whose slot comes after the budget is spent, the run is
 * stopped or, with `halt`, its search batch was halted, does not start; any trial that ends without an outcome halts its
 * batch before its slot frees, so the batch's queued trials do not start.
 */
function trialAttempt(run: RunContext, task: SearchTask, planOf: (trial: Trial) => FixturePlan, halt?: AbortController) {
  const upstream = run.upstreamOf(task.fixture);
  const stopCondition: StopCondition = task.execution.stopCondition ?? { kind: "completion" };
  return (trial: Trial): Promise<Outcome> => run.sessions.run(async () => {
    if (halt?.signal.aborted) {
      return { kind: "error", trialId: trial.id, error: batchHalted };
    }
    if (!run.budget.admit()) {
      halt?.abort();
      return { kind: "error", trialId: trial.id, error: notStarted };
    }
    run.log.info({ trialId: trial.id }, "trial started");
    const job = {
      ...task.execution,
      stopCondition,
      permissions: task.permissions,
      plan: planOf(trial),
      ...(upstream && { upstream }),
      timeoutMs: run.sessionTimeoutMs,
    };
    const outcome = await runSessions(run, trial, job);
    if (outcome.kind === "error") {
      halt?.abort();
    }
    return outcome;
  });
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

/** Where a group of trials writes, the fixture each runs on, and the search batch it belongs to, if any. */
type TrialGroup = { dir: string; planOf: (trial: Trial) => FixturePlan; halt?: AbortController | undefined };

/**
 * The steps of `task`'s trials in `group`: each outcome written to `outcome-<trial ID>.json` and each judgment to
 * `judgment-<trial ID>.json` as it ends, and the frozen judgments to `judgments.json`.
 */
export function trialSteps(run: RunContext, task: SearchTask, { dir, planOf, halt }: TrialGroup): ExperimentSteps {
  const attempt = trialAttempt(run, task, planOf, halt);
  return {
    random: run.random,
    blindId: newBlindId,
    runTrial: async (trial) => {
      const outcome = await attempt(trial);
      recordTrial(run, outcome);
      await writeFile(join(dir, `outcome-${trial.id}.json`), JSON.stringify(outcome, null, 2));
      return outcome;
    },
    judge: (blindId, outcome) => run.judges.run(() => judgeTrial(run, task, blindId, outcome)),
    recordJudgment: (trialId, judged) => writeFile(join(dir, `judgment-${trialId}.json`), JSON.stringify(judged, null, 2)),
    freeze: (judgments) => writeFile(join(dir, "judgments.json"), JSON.stringify(judgments, null, 2), { flag: "wx" }),
  };
}

/** The run's model, with each call stopped when the run stops or after the judgment timeout. */
export function timedModelCaller(run: RunContext): ModelCaller {
  return (prompt, signal) => run.model(prompt, AbortSignal.any([run.signal, AbortSignal.timeout(run.judgmentTimeoutMs), ...(signal ? [signal] : [])]));
}
