import { describe, expect, test } from "vitest";
import { z } from "zod";
import { calibrate, calibrateSuite, benchmarkCalibration } from "../../src/judge/calibration.ts";
import type { CalibrationEffects } from "../../src/judge/calibration.ts";
import { CalibrationSuite, Benchmark } from "../../src/models.ts";
import type { CalibrationExpectation, CalibrationSelection, Model, Rubric } from "../../src/models.ts";
import type { ModelCaller, SingleModelAccess } from "../../src/harness/model-calls.ts";

const model: Model = { providerID: "azure", id: "model" };
const rubric: Rubric = {
  task: "Write a note.",
  materials: "The change.",
  example: "A note.",
  checks: [
    { id: "accurate", question: "Is every claim accurate?", required: true, kind: "precision" },
    { id: "complete", question: "Does it cover the change?", required: true, kind: "recall" },
    { id: "short", question: "Is it short?", required: false },
  ],
};

/** A submission whose note is `note`; the fake judge decides its verdict from the text. */
const note = (text: string) => ({ files: { "note.md": text } });

const suiteInput = {
  model,
  tasks: {
    notes: {
      rubric,
      cases: [
        { id: "good", submission: note("good"), expect: { kind: "pass" } },
        { id: "imprecise", submission: note("imprecise"), expect: { kind: "fail-precision" } },
        { id: "incomplete", submission: note("incomplete"), expect: { kind: "fail-recall" } },
      ],
    },
    other: { rubric, cases: [{ id: "good", submission: note("good"), expect: { kind: "pass" } }] },
  },
};
const suite = CalibrationSuite.parse(suiteInput);

const answer = (passed: boolean) => ({ passed, reason: passed ? "yes" : "no" });

/** The verdict the fake judge gives a note: `imprecise` fails `accurate`, `incomplete` fails `complete`. */
function verdictFor(prompt: string) {
  return JSON.stringify({ checks: { accurate: answer(!prompt.includes("imprecise")), complete: answer(!prompt.includes("incomplete")), short: answer(true) } });
}

/** A judge answering each call from `verdictFor` at `costUSD`, recording each prompt and the most calls in flight. */
function fakeJudge(costUSD = 0.001, gate: () => Promise<void> = async () => {}) {
  const prompts: Array<string> = [];
  let running = 0;
  let maxRunning = 0;
  const caller: ModelCaller = async (prompt) => {
    prompts.push(prompt);
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    await gate();
    running -= 1;
    return { response: verdictFor(prompt), model: { providerID: "azure", id: "model", variant: "" }, costUSD, tokens: { input: 0, output: 0, reasoning: 0 } };
  };
  return { caller, prompts, maxRunning: () => maxRunning };
}

const LogLine = z.looseObject({ msg: z.string(), caseId: z.string().optional() });

/** A progress stream recording each log line. */
function progress() {
  const lines: Array<z.infer<typeof LogLine>> = [];
  return { lines, stream: { write: (line: string) => void lines.push(LogLine.parse(JSON.parse(line))) } };
}

/** Opens `call` for every model, recording the models opened and how many were released. */
function hosts(call: ModelCaller) {
  const opened: Array<Model> = [];
  let released = 0;
  const open = async (opening: Model): Promise<SingleModelAccess> => {
    opened.push(opening);
    return { call, [Symbol.asyncDispose]: async () => void (released += 1) };
  };
  return { open, opened, released: () => released };
}

/** Calibrates the cases of `calibrating` that `selection` names against `judge`, within $1 unless it says otherwise. */
const calibrateWith = (calibrating: CalibrationSuite, judge: ModelCaller, selection: Partial<CalibrationSelection> = {}, log = progress()) =>
  calibrateSuite(calibrating, { budgetUSD: 1, ...selection }, new AbortController().signal, { openModelCaller: hosts(judge).open, progress: log.stream });

const withCases = (cases: Array<unknown>, checks: Rubric["checks"] = rubric.checks) => ({ model, tasks: { notes: { rubric: { ...rubric, checks }, cases } } });
/** The rubric's checks without its required checks of `kind`. */
const requiredOf = (kind: "precision" | "recall") => rubric.checks.filter((check) => check.kind !== kind || !check.required);

describe("CalibrationSuite", () => {

  test.each([
    { name: "a repeated case ID", input: withCases([{ id: "a", submission: note("x"), expect: { kind: "pass" } }, { id: "a", submission: note("y"), expect: { kind: "fail" } }]), message: /case ID a is used more than once/ },
    { name: "fail on a rubric with only reported checks", input: withCases([{ id: "a", submission: note("x"), expect: { kind: "fail" } }], rubric.checks.map((check) => ({ ...check, required: false }))), message: /`fail` needs a required check/ },
    { name: "fail-precision without a required precision check", input: withCases([{ id: "a", submission: note("x"), expect: { kind: "fail-precision" } }], requiredOf("precision")), message: /needs a required precision check/ },
    { name: "fail-recall without a required recall check", input: withCases([{ id: "a", submission: note("x"), expect: { kind: "fail-recall" } }], requiredOf("recall")), message: /needs a required recall check/ },
    { name: "an expected check the rubric does not have", input: withCases([{ id: "a", submission: note("x"), expect: { kind: "checks", checks: { accurate: true, tone: false } } }]), message: /no check tone/ },
  ])("rejects $name", ({ input, message }) => {
    const parsed = CalibrationSuite.safeParse(input);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.message).toMatch(message);
  });

  test("a precision check that is only reported does not satisfy fail-precision", () => {
    const reported = rubric.checks.map((check) => (check.kind === "precision" ? { ...check, required: false } : check));
    expect(CalibrationSuite.safeParse(withCases([{ id: "a", submission: note("x"), expect: { kind: "fail-precision" } }], reported)).success).toBe(false);
  });
});

/** The `task/case` IDs calibrating `suite` with `selection` judges. */
const selectedIds = async (selection: Partial<CalibrationSelection>) => (await calibrateWith(suite, fakeJudge().caller, selection)).results.map(({ taskId, caseId }) => `${taskId}/${caseId}`);

describe("calibrateSuite", () => {
  test("composes every case of every task with its task's rubric", async () => {
    const judge = fakeJudge();
    const result = await calibrateWith(suite, judge.caller);
    expect(result.results.map(({ taskId, caseId, expect: expected }) => [`${taskId}/${caseId}`, expected.kind])).toEqual([
      ["notes/good", "pass"], ["notes/imprecise", "fail-precision"], ["notes/incomplete", "fail-recall"], ["other/good", "pass"],
    ]);
    expect(judge.prompts.every((prompt) => rubric.checks.every((check) => prompt.includes(check.question)))).toBe(true);
    expect(judge.prompts[1]).toContain("imprecise");
  });

  test("selects one task's cases, and of those the named case IDs", async () => {
    expect(await selectedIds({ only: ["notes"], cases: ["incomplete", "good"] })).toEqual(["notes/good", "notes/incomplete"]);
    expect(await selectedIds({ cases: ["good"] })).toEqual(["notes/good", "other/good"]);
    expect(await selectedIds({ only: ["other", "notes"], cases: ["good"] })).toEqual(["notes/good", "other/good"]);
  });

  test("judges every case, compares it with its expectation and logs each verdict", async () => {
    const log = progress();
    const result = await calibrateWith(suite, fakeJudge().caller, { only: ["notes"] }, log);
    expect(result).toMatchObject({ model, calibrated: true, totals: { cases: 3, matched: 3, mismatched: 0, errors: 0, stopped: false, overBudget: false } });
    expect(result.totals.spentUSD).toBeCloseTo(0.003);
    expect(result.results.map(({ caseId, verdict }) => [caseId, verdict.kind])).toEqual([["good", "matched"], ["imprecise", "matched"], ["incomplete", "matched"]]);
    expect(log.lines.filter((line) => line.msg === "case judged").map((line) => line.caseId)).toEqual(expect.arrayContaining(["good", "imprecise", "incomplete"]));
  });

  test("runs at most `concurrency` judgments at once", async () => {
    const judge = fakeJudge(0, () => new Promise<void>((resolve) => { setImmediate(resolve); }));
    await calibrateWith(suite, judge.caller, { concurrency: 2 });
    expect(judge.prompts).toHaveLength(4);
    expect(judge.maxRunning()).toBe(2);
  });

  test("once the recorded cost passes the budget, no new case is judged and the judge is not calibrated", async () => {
    const judge = fakeJudge(0.003);
    const result = await calibrateWith(suite, judge.caller, { budgetUSD: 0.004, concurrency: 1 });
    expect(judge.prompts).toHaveLength(2);
    expect(result.results.map(({ verdict }) => verdict.kind)).toEqual(["matched", "matched", "error", "error"]);
    expect(result).toMatchObject({ calibrated: false, totals: { errors: 2, overBudget: true } });
  });

  test("a signal that already aborted fails before opening a host", async () => {
    const host = hosts(fakeJudge().caller);
    const stop = new AbortController();
    stop.abort();
    await expect(calibrateSuite(suite, { budgetUSD: 1 }, stop.signal, { openModelCaller: host.open, progress: progress().stream })).rejects.toMatchObject({ name: "AbortError" });
    expect(host.opened).toEqual([]);
  });
});

/** A judge answering `accurate`, `complete` and `short` as given, with reasons "a", "c" and "s". */
const answering = (accurate: boolean, complete: boolean, short = true): ModelCaller => async () => ({
  response: JSON.stringify({ checks: { accurate: { passed: accurate, reason: "a" }, complete: { passed: complete, reason: "c" }, short: { passed: short, reason: "s" } } }),
  model: { providerID: "azure", id: "model", variant: "" },
  costUSD: 0,
  tokens: { input: 0, output: 0, reasoning: 0 },
});

/** The calibration result of one case expecting `expectation`, judged by `judge`. */
const calibrateOne = (expectation: CalibrationExpectation, judge: ModelCaller) =>
  calibrateWith(CalibrationSuite.parse(withCases([{ id: "a", submission: note("x"), expect: expectation }])), judge);
const verdict = async (expectation: CalibrationExpectation, judge: ModelCaller) => (await calibrateOne(expectation, judge)).results[0]?.verdict;

describe("expectations", () => {
  test.each([
    { expect: { kind: "pass" }, matches: [answering(true, true, false)], mismatches: [answering(false, true), answering(true, false)] },
    { expect: { kind: "fail" }, matches: [answering(false, true), answering(true, false), answering(false, false)], mismatches: [answering(true, true, false)] },
    { expect: { kind: "fail-precision" }, matches: [answering(false, true)], mismatches: [answering(true, true), answering(true, false), answering(false, false)] },
    { expect: { kind: "fail-recall" }, matches: [answering(true, false)], mismatches: [answering(true, true), answering(false, true), answering(false, false)] },
    { expect: { kind: "checks", checks: { accurate: true, short: false } }, matches: [answering(true, false, false)], mismatches: [answering(true, true, true), answering(false, true, false)] },
  ] satisfies Array<{ expect: CalibrationExpectation; matches: Array<ModelCaller>; mismatches: Array<ModelCaller> }>)("$expect.kind matches only the judgments that meet it", async ({ expect: expectation, matches, mismatches }) => {
    const kinds = (judges: Array<ModelCaller>) => Promise.all(judges.map(async (judge) => (await verdict(expectation, judge))?.kind));
    expect(await kinds(matches)).toEqual(matches.map(() => "matched"));
    expect(await kinds(mismatches)).toEqual(mismatches.map(() => "mismatched"));
  });

  test("a mismatch names each check that went the wrong way, with the judge's reason, and the judge is not calibrated", async () => {
    const result = await calibrateOne({ kind: "fail-precision" }, answering(true, false));
    expect(result.results[0]?.verdict).toEqual({
      kind: "mismatched",
      mismatches: ["expected a required precision check to fail; every one passed", "expected required recall check complete to pass; it failed: c"],
    });
    expect(result.calibrated).toBe(false);
  });

  test("a failed judge call is an error verdict, and the judge is not calibrated", async () => {
    const result = await calibrateOne({ kind: "pass" }, async () => {
      throw new Error("the provider is down");
    });
    expect(result.results[0]?.verdict).toEqual({ kind: "error", error: "the provider is down" });
    expect(result).toMatchObject({ calibrated: false, totals: { errors: 1 } });
  });
});

/** Effects recording the interrupt handler and whether it was removed, and each printed line. */
function calibrationEffects() {
  const interrupts: Array<() => void> = [];
  const removed: Array<boolean> = [];
  const printed: Array<string> = [];
  const value: CalibrationEffects & { print: (line: string) => void } = {
    print: (line) => void printed.push(line),
    progress: progress().stream,
    onInterrupt: (interrupt) => {
      interrupts.push(interrupt);
      return () => void removed.push(true);
    },
  };
  return { value, interrupts, removed, printed };
}

describe("calibrate", () => {
  test("judges every case through one host for the suite's model, releases it and prints the result once", async () => {
    const judge = fakeJudge();
    const host = hosts(judge.caller);
    const run = calibrationEffects();
    const result = await calibrate(suite, { budgetUSD: 1 }, host.open, run.value);
    expect(host.opened).toEqual([model]);
    expect(host.released()).toBe(1);
    expect(judge.prompts).toHaveLength(4);
    expect(run.printed.map((line) => JSON.parse(line) as unknown)).toEqual([result]);
    expect(run.removed).toEqual([true]);
  });

  test("an interrupt cancels the running judgment, starts no new case, and the host is still released", async () => {
    const run = calibrationEffects();
    const answered = fakeJudge();
    let calls = 0;
    // The first case is answered; the second is interrupted while it runs and waits for its call to be aborted.
    const host = hosts(async (prompt, signal) => {
      calls += 1;
      if (calls === 1) {
        return answered.caller(prompt, signal);
      }
      const aborted = new Promise<never>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("cancelled call")), { once: true });
      });
      run.interrupts[0]?.();
      return aborted;
    });
    const result = await calibrate(suite, { budgetUSD: 1, concurrency: 1 }, host.open, run.value);
    expect(calls).toBe(2);
    expect(result.results.map(({ verdict }) => verdict)).toEqual([
      { kind: "matched" },
      { kind: "error", error: "cancelled call" },
      { kind: "error", error: expect.stringMatching(/^not started/) },
      { kind: "error", error: expect.stringMatching(/^not started/) },
    ]);
    expect(result).toMatchObject({ calibrated: false, totals: { stopped: true } });
    expect(host.released()).toBe(1);
  });

  test.each([
    { name: "an unknown task", selection: { only: ["missing"] }, message: /no task missing; the calibration suite declares notes, other/ },
    { name: "an unknown case", selection: { cases: ["missing"] }, message: /no case missing/ },
    { name: "a case ID that is not in the selected task", selection: { only: ["other"], cases: ["imprecise"] }, message: /no case imprecise in task other/ },
  ])("$name fails before opening a host", async ({ selection, message }) => {
    const host = hosts(fakeJudge().caller);
    await expect(calibrate(suite, { budgetUSD: 1, ...selection }, host.open, calibrationEffects().value)).rejects.toThrow(message);
    expect(host.opened).toEqual([]);
  });
});

const fixture = { baseCommit: "a".repeat(40), changeCommit: "b".repeat(40), exclude: [], baseEdits: [] };
/** A benchmark task judged on `rubric`, with `calibration` cases when given. */
const task = (calibration?: Array<object>) => ({ execution: { prompt: "Write.", withheld: [], outcome: { kind: "files", paths: ["note.md"] } }, judgment: rubric, target: 1, ...(calibration && { calibration }) });

describe("benchmarkCalibration", () => {
  const calibrated = Benchmark.parse({
    problem: "Notes miss the change.",
    fixture,
    tasks: { notes: task(suiteInput.tasks.notes.cases), plain: task(), other: task(suiteInput.tasks.other.cases) },
  });

  test("compiles the calibrated tasks' cases with each task's own rubric and the judge model", () => {
    expect(benchmarkCalibration(calibrated, model)).toEqual(suite);
  });

  test("refuses a selected task without calibration cases, and a benchmark without any", () => {
    expect(() => benchmarkCalibration(calibrated, model, ["notes", "plain"])).toThrow(/task plain has no calibration cases/);
    expect(() => benchmarkCalibration(Benchmark.parse({ problem: "Notes miss the change.", fixture, tasks: { plain: task() } }), model)).toThrow(/no task of the benchmark has calibration cases/);
  });
});
