/**
 * Calibrates a judge model on known submissions: judges each case of a calibration file and compares the judgment with
 * the verdict the case expects. A calibration file is JSON, a {@link CalibrationSuite}, so it needs no Git repository.
 */
import { readFile } from "node:fs/promises";
import { pino } from "pino";
import type { DestinationStream } from "pino";
import { z } from "zod";
import { judgeCaseUnderBudget, judgmentCostUSD, newBlindId } from "./judgment.ts";
import { CalibrationSuite } from "./models.ts";
import type {
  CalibrationCase,
  CalibrationCaseResult,
  CalibrationExpectation,
  CalibrationResult,
  CalibrationSelection,
  CalibrationVerdict,
  Judgment,
  Model,
  Rubric,
} from "./models.ts";
import type { ModelCaller, SingleModelAccess } from "./opencode/host.ts";
import { mapConcurrently, trackBudget } from "./orchestration.ts";

/**
 * The cases `selection` names, each composed with its task's rubric: every case of task `only`, or of every task, and
 * of those only the cases whose ID is in `cases`. Throws when `only` names no task or a listed case ID is in none of
 * the selected tasks.
 */
export function expandCases(suite: CalibrationSuite, selection: Pick<CalibrationSelection, "only" | "cases">): Array<CalibrationCase> {
  const tasks = Object.entries(suite.tasks).filter(([id]) => selection.only === undefined || id === selection.only);
  if (tasks.length === 0) {
    throw new Error(`no task with id ${selection.only}; the calibration file declares ${Object.keys(suite.tasks).join(", ")}`);
  }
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

/** Each way a scored judgment differs from `expect`; empty when it meets it. */
function mismatchesOf(rubric: Rubric, expect: CalibrationExpectation, judgment: Extract<Judgment, { kind: "scored" }>): Array<string> {
  const required = rubric.checks.filter((check) => check.required);
  const failed = (kind?: "precision" | "recall") =>
    required.filter((check) => (kind === undefined || check.kind === kind) && judgment.checks[check.id]?.passed !== true);
  const onlyFails = (failing: "precision" | "recall", passing: "precision" | "recall") => [
    ...(failed(failing).length === 0 ? [`expected a required ${failing} check to fail; every one passed`] : []),
    ...failed(passing).map((check) => `expected required ${passing} check ${check.id} to pass; it ${answered(judgment, check.id)}`),
  ];
  switch (expect.kind) {
    case "pass":
      return failed().map((check) => `expected required check ${check.id} to pass; it ${answered(judgment, check.id)}`);
    case "fail":
      return failed().length === 0 ? ["expected a required check to fail; every one passed"] : [];
    case "fail-precision":
      return onlyFails("precision", "recall");
    case "fail-recall":
      return onlyFails("recall", "precision");
    case "checks":
      return Object.entries(expect.checks).flatMap(([id, passed]) =>
        (judgment.checks[id]?.passed === true) === passed ? [] : [`expected check ${id} to ${passed ? "pass" : "fail"}; it ${answered(judgment, id)}`],
      );
    default:
      return expect satisfies never;
  }
}

/** Whether `judgment` meets `expect` for a case judged on `rubric`; an `error` judgment has no verdict to compare. */
export function evaluateExpectation(rubric: Rubric, expect: CalibrationExpectation, judgment: Judgment): CalibrationVerdict {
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

/**
 * Counts the case results. The judge is calibrated when at least one case ran and every case matched, and the run was
 * neither stopped nor over budget.
 */
export function summarizeCalibration(
  model: Model,
  results: ReadonlyArray<CalibrationCaseResult>,
  budgetUSD: number,
  spentUSD: number,
  stopped: boolean,
): CalibrationResult {
  const count = (kind: CalibrationVerdict["kind"]) => results.filter((result) => result.verdict.kind === kind).length;
  const totals = {
    cases: results.length,
    matched: count("matched"),
    mismatched: count("mismatched"),
    errors: count("error"),
    spentUSD,
    stopped,
    overBudget: spentUSD > budgetUSD,
  };
  const calibrated = totals.cases > 0 && totals.mismatched === 0 && totals.errors === 0 && !stopped && !totals.overBudget;
  return { model, calibrated, totals, results: [...results] };
}

/** Reads `file` as UTF-8 JSON and parses it. Throws when it is not JSON or not a valid calibration suite. */
export async function loadCalibrationSuite(file: string, read: (path: string) => Promise<string>): Promise<CalibrationSuite> {
  const text = await read(file);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const suite = CalibrationSuite.safeParse(json);
  if (!suite.success) {
    throw new Error(`${file} is not a valid calibration file:\n${z.prettifyError(suite.error)}`);
  }
  return suite.data;
}

/** What one calibration run is limited by: the selection's budget and concurrency, and a signal that stops it. */
export type CalibrationLimits = Pick<CalibrationSelection, "budgetUSD" | "concurrency"> & { signal: AbortSignal };

/**
 * Judges `cases` with `judge`, the judge model `model`, at most `limits.concurrency` at a time (default 3), and
 * compares each judgment with its case's expectation. Each judgment gets 15 minutes. Logs each case's verdict to
 * `effects.progress`.
 *
 * - Once the recorded cost passes `limits.budgetUSD`, no new case starts and judgments already running finish.
 * - When `limits.signal` aborts, no new case starts and judgments already running are cancelled.
 *
 * Either way, every case without a scored judgment is an `error` result.
 */
export async function runCalibration(
  model: Model,
  cases: ReadonlyArray<CalibrationCase>,
  limits: CalibrationLimits,
  judge: ModelCaller,
  effects: { progress: DestinationStream },
): Promise<CalibrationResult> {
  const log = pino({}, effects.progress);
  const budget = trackBudget(limits.budgetUSD, limits.signal);
  // The same limit a run gives each judgment.
  const timeoutMs = 15 * 60_000;
  log.info({ model, cases: cases.length }, "calibration started");
  const results = await mapConcurrently(cases, limits.concurrency ?? 3, async (item): Promise<CalibrationCaseResult> => {
    const judgment = await judgeCaseUnderBudget(judge, newBlindId(), item.case, { timeoutMs, signal: limits.signal, budget });
    const verdict = evaluateExpectation(item.case.rubric, item.expect, judgment);
    const costUSD = judgmentCostUSD(judgment);
    log.info({ taskId: item.taskId, caseId: item.id, verdict, costUSD }, "case judged");
    return { taskId: item.taskId, caseId: item.id, expect: item.expect, verdict, judgment, costUSD };
  });
  return summarizeCalibration(model, results, limits.budgetUSD, budget.spent(), limits.signal.aborted);
}

export type CalibrationEffects = {
  read: (path: string) => Promise<string>;
  progress: DestinationStream;
  /** Calls `interrupt` when the user interrupts the command; returns what stops listening. */
  onInterrupt: (interrupt: () => void) => () => void;
};

function processCalibrationEffects(): CalibrationEffects {
  return {
    read: (path) => readFile(path, "utf8"),
    progress: pino.destination(2),
    onInterrupt: (interrupt) => {
      process.once("SIGINT", interrupt);
      return () => { process.off("SIGINT", interrupt); };
    },
  };
}

/**
 * Loads the calibration file `options.file`, judges its selected cases through one model host opened for the file's
 * model, prints the {@link CalibrationResult} as one JSON line and returns it. An invalid file or selection fails
 * before the host opens. An interrupt cancels running judgments and starts no new case. The host is released after
 * every judgment ends, whether the run succeeded, failed or was interrupted.
 */
export async function calibrate(
  options: CalibrationSelection,
  openModelCaller: (model: Model) => Promise<SingleModelAccess>,
  print: (line: string) => void,
  effects: CalibrationEffects = processCalibrationEffects(),
): Promise<CalibrationResult> {
  const suite = await loadCalibrationSuite(options.file, effects.read);
  const cases = expandCases(suite, options);
  await using resources = new AsyncDisposableStack();
  const access = resources.use(await openModelCaller(suite.model));
  const stop = new AbortController();
  resources.defer(effects.onInterrupt(() => stop.abort()));
  const result = await runCalibration(suite.model, cases, { budgetUSD: options.budgetUSD, concurrency: options.concurrency, signal: stop.signal }, access.call, effects);
  print(JSON.stringify(result));
  return result;
}
