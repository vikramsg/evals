/**
 * Calibrates a judge model on known submissions: judges each case of a {@link CalibrationSuite}, compiled from a benchmark's
 * tasks or given whole through the API, and compares the judgment with the verdict the case expects.
 */
import { pino } from "pino";
import type { DestinationStream } from "pino";
import { judgeCaseUnderBudget, judgmentCostUSD, newBlindId } from "./judgment.ts";
import type {
  CalibrationCase,
  CalibrationSuite,
  CalibrationCaseResult,
  CalibrationExpectation,
  CalibrationResult,
  CalibrationSelection,
  CalibrationVerdict,
  Judgment,
  Model,
  Rubric,
  Benchmark,
} from "../models.ts";
import type { ModelCaller, SingleModelAccess } from "../harness/index.ts";
import { mapConcurrently, trackBudget } from "../orchestration.ts";

/**
 * The cases `selection` names, each composed with its task's rubric: every case of the tasks in `only`, or of every
 * task, and of those only the cases whose ID is in `cases`. Throws when `only` names an unknown task or a listed case
 * ID is in none of the selected tasks.
 */
function expandCases(suite: CalibrationSuite, selection: Pick<CalibrationSelection, "only" | "cases">): Array<CalibrationCase> {
  const unknown = (selection.only ?? []).filter((id) => !Object.hasOwn(suite.tasks, id));
  if (unknown.length > 0) {
    throw new Error(`no task ${unknown.join(", ")}; the calibration suite declares ${Object.keys(suite.tasks).join(", ")}`);
  }
  const tasks = Object.entries(suite.tasks).filter(([id]) => selection.only === undefined || selection.only.includes(id));
  const cases = tasks.flatMap(([taskId, task]) =>
    task.cases.map((entry): CalibrationCase => ({ taskId, id: entry.id, case: { rubric: task.rubric, submission: entry.submission }, expect: entry.expect })),
  );
  const named = selection.cases;
  if (named === undefined) {
    return cases;
  }
  const missing = named.filter((id) => !cases.some((item) => item.id === id));
  if (missing.length > 0) {
    throw new Error(`no case ${missing.join(", ")} in task ${tasks.map(([id]) => id).join(", ")}`);
  }
  return cases.filter((item) => named.includes(item.id));
}

/** How the judge answered check `id`, such as "failed: <reason>". */
function answered(judgment: Extract<Judgment, { kind: "scored" }>, id: string): string {
  const answer = judgment.checks[id];
  return answer === undefined ? "was not answered" : `${answer.passed ? "passed" : "failed"}: ${answer.reason}`;
}

type CheckKind = "precision" | "recall";

/** The checks of `required` that `judgment` did not pass, only those of `kind` when it is given. */
function failedRequired(required: Rubric["checks"], judgment: Extract<Judgment, { kind: "scored" }>, kind?: CheckKind): Rubric["checks"] {
  return required.filter((check) => (kind === undefined || check.kind === kind) && judgment.checks[check.id]?.passed !== true);
}

/** How `judgment` differs from failing only on `failing` checks: no required `failing` check failed, or a `passing` one did. */
function onlyFailsMismatches(required: Rubric["checks"], judgment: Extract<Judgment, { kind: "scored" }>, failing: CheckKind, passing: CheckKind): Array<string> {
  return [
    ...(failedRequired(required, judgment, failing).length === 0 ? [`expected a required ${failing} check to fail; every one passed`] : []),
    ...failedRequired(required, judgment, passing).map((check) => `expected required ${passing} check ${check.id} to pass; it ${answered(judgment, check.id)}`),
  ];
}

/** Each way a scored judgment differs from `expect`; empty when it meets it. */
function mismatchesOf(rubric: Rubric, expect: CalibrationExpectation, judgment: Extract<Judgment, { kind: "scored" }>): Array<string> {
  const required = rubric.checks.filter((check) => check.required);
  switch (expect.kind) {
    case "pass":
      return failedRequired(required, judgment).map((check) => `expected required check ${check.id} to pass; it ${answered(judgment, check.id)}`);
    case "fail":
      return failedRequired(required, judgment).length === 0 ? ["expected a required check to fail; every one passed"] : [];
    case "fail-precision":
      return onlyFailsMismatches(required, judgment, "precision", "recall");
    case "fail-recall":
      return onlyFailsMismatches(required, judgment, "recall", "precision");
    case "checks":
      return Object.entries(expect.checks).flatMap(([id, passed]) =>
        (judgment.checks[id]?.passed === true) === passed ? [] : [`expected check ${id} to ${passed ? "pass" : "fail"}; it ${answered(judgment, id)}`],
      );
    default:
      return expect satisfies never;
  }
}

/** Whether `judgment` meets `expect` for a case judged on `rubric`; an `error` judgment has no verdict to compare. */
function evaluateExpectation(rubric: Rubric, expect: CalibrationExpectation, judgment: Judgment): CalibrationVerdict {
  switch (judgment.kind) {
    case "scored": {
      const mismatches = mismatchesOf(rubric, expect, judgment);
      return mismatches.length === 0 ? { kind: "matched" } : { kind: "mismatched", mismatches };
    }
    case "error":
      return { kind: "error", error: judgment.error };
    default:
      return judgment satisfies never;
  }
}

/** How many of `results` have a verdict of `kind`. */
function countVerdicts(results: ReadonlyArray<CalibrationCaseResult>, kind: CalibrationVerdict["kind"]): number {
  return results.filter((result) => result.verdict.kind === kind).length;
}

/** How a calibration run ended: its budget, what it spent and whether it was stopped. */
type CalibrationSpend = { budgetUSD: number; spentUSD: number; stopped: boolean };

/**
 * Counts the case results. The judge is calibrated when at least one case ran and every case matched, and the run was
 * neither stopped nor over budget.
 */
function summarizeCalibration(
  model: Model,
  results: ReadonlyArray<CalibrationCaseResult>,
  { budgetUSD, spentUSD, stopped }: CalibrationSpend,
): CalibrationResult {
  const totals = {
    cases: results.length,
    matched: countVerdicts(results, "matched"),
    mismatched: countVerdicts(results, "mismatched"),
    errors: countVerdicts(results, "error"),
    spentUSD,
    stopped,
    overBudget: spentUSD > budgetUSD,
  };
  const calibrated = totals.cases > 0 && totals.mismatched === 0 && totals.errors === 0 && !stopped && !totals.overBudget;
  return { model, calibrated, totals, results: [...results] };
}

/** What one calibration run is limited by: the selection's budget and concurrency, and a signal that stops it. */
type CalibrationLimits = Pick<CalibrationSelection, "budgetUSD" | "concurrency"> & { signal: AbortSignal };

/**
 * Judges `cases` with `effects.judge`, the judge model `model`, at most `limits.concurrency` at a time (default 8), and
 * compares each judgment with its case's expectation. Each judgment gets 15 minutes. Logs each case's verdict to
 * `effects.progress`.
 *
 * - Once the recorded cost passes `limits.budgetUSD`, no new case starts and judgments already running finish.
 * - When `limits.signal` aborts, no new case starts and judgments already running are cancelled.
 *
 * Either way, every case without a scored judgment is an `error` result.
 */
async function runCalibration(
  model: Model,
  cases: ReadonlyArray<CalibrationCase>,
  limits: CalibrationLimits,
  { judge, progress }: { judge: ModelCaller; progress: DestinationStream },
): Promise<CalibrationResult> {
  const log = pino({}, progress);
  const budget = trackBudget(limits.budgetUSD, limits.signal);
  // The same limit a run gives each judgment.
  const timeoutMs = 15 * 60_000;
  log.info({ model, cases: cases.length }, "calibration started");
  const results = await mapConcurrently(cases, limits.concurrency ?? 8, async (item): Promise<CalibrationCaseResult> => {
    const judgment = await judgeCaseUnderBudget(judge, newBlindId(), item.case, { timeoutMs, signal: limits.signal, budget });
    const verdict = evaluateExpectation(item.case.rubric, item.expect, judgment);
    const costUSD = judgmentCostUSD(judgment);
    log.info({ taskId: item.taskId, caseId: item.id, verdict, costUSD }, "case judged");
    return { taskId: item.taskId, caseId: item.id, expect: item.expect, verdict, judgment, costUSD };
  });
  return summarizeCalibration(model, results, { budgetUSD: limits.budgetUSD, spentUSD: budget.spent(), stopped: limits.signal.aborted });
}

export type CalibrationEffects = {
  progress: DestinationStream;
  /** Calls `interrupt` when the user interrupts the command; returns what stops listening. */
  onInterrupt: (interrupt: () => void) => () => void;
};

/** This process's calibration effects, with `onInterrupt` listening for the user's interrupt. */
export function processCalibrationEffects(onInterrupt: CalibrationEffects["onInterrupt"]): CalibrationEffects {
  return { progress: pino.destination(2), onInterrupt };
}

/**
 * Judges the cases of `suite` that `options` selects through one model host, opened with `openModelCaller` for the
 * suite's model. An unknown task or case fails before the host opens, and so does a `signal` that already aborted.
 * When `signal` aborts later, running judgments are cancelled and no new case starts. The host is released after every
 * judgment ends.
 */
export async function calibrateSuite(
  suite: CalibrationSuite,
  options: CalibrationSelection,
  signal: AbortSignal,
  { openModelCaller, progress }: { openModelCaller: (model: Model) => Promise<SingleModelAccess>; progress: DestinationStream },
): Promise<CalibrationResult> {
  const cases = expandCases(suite, options);
  signal.throwIfAborted();
  await using access = await openModelCaller(suite.model);
  signal.throwIfAborted();
  return await runCalibration(suite.model, cases, { budgetUSD: options.budgetUSD, concurrency: options.concurrency, signal }, { judge: access.call, progress });
}

/**
 * The calibration suite of `benchmark`'s tasks that have calibration cases, each with the task's own rubric, judged by
 * `model`. Throws when a task in `only` has no calibration cases, or no task has any.
 */
export function benchmarkCalibration(benchmark: Benchmark, model: Model, only?: ReadonlyArray<string>): CalibrationSuite {
  const uncalibrated = (only ?? []).filter((id) => Object.hasOwn(benchmark.tasks, id) && benchmark.tasks[id]?.calibration === undefined);
  if (uncalibrated.length > 0) {
    throw new Error(`task ${uncalibrated.join(", ")} has no calibration cases`);
  }
  const tasks = Object.entries(benchmark.tasks).flatMap(([id, task]) => (task.calibration ? [[id, { rubric: task.judgment, cases: task.calibration }] as const] : []));
  if (tasks.length === 0) {
    throw new Error("no task of the benchmark has calibration cases");
  }
  return { model, tasks: Object.fromEntries(tasks) };
}

/**
 * Calibrates the selected cases of `suite` with {@link calibrateSuite}, prints the {@link CalibrationResult} as one JSON
 * line and returns it. An interrupt aborts the calibration.
 */
export async function calibrate(
  suite: CalibrationSuite,
  options: CalibrationSelection,
  openModelCaller: (model: Model) => Promise<SingleModelAccess>,
  { print, ...effects }: CalibrationEffects & { print: (line: string) => void },
): Promise<CalibrationResult> {
  const stop = new AbortController();
  using interrupts = new DisposableStack();
  interrupts.defer(effects.onInterrupt(() => stop.abort()));
  const result = await calibrateSuite(suite, options, stop.signal, { openModelCaller, progress: effects.progress });
  print(JSON.stringify(result));
  return result;
}
