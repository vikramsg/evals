import { describe, expect, test } from "vitest";
import { z } from "zod";
import { calibrate, evaluateExpectation, expandCases, loadCalibrationSuite, runCalibration, summarizeCalibration } from "../src/calibration.ts";
import type { CalibrationEffects, CalibrationLimits } from "../src/calibration.ts";
import { CalibrationSuite } from "../src/models.ts";
import type { CalibrationCaseResult, CalibrationExpectation, CalibrationVerdict, Judgment, Model, Rubric } from "../src/models.ts";
import type { ModelCaller, SingleModelAccess } from "../src/model-calls.ts";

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

const limits = (overrides: Partial<CalibrationLimits> = {}): CalibrationLimits => ({
  budgetUSD: 1, signal: new AbortController().signal, ...overrides,
});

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

describe("expandCases", () => {
  test("composes every case of every task with its task's rubric", () => {
    const cases = expandCases(suite, {});
    expect(cases.map(({ taskId, id }) => `${taskId}/${id}`)).toEqual(["notes/good", "notes/imprecise", "notes/incomplete", "other/good"]);
    expect(cases[1]).toEqual({ taskId: "notes", id: "imprecise", case: { rubric, submission: note("imprecise") }, expect: { kind: "fail-precision" } });
  });

  test("selects one task's cases, and of those the named case IDs", () => {
    expect(expandCases(suite, { only: "notes", cases: ["incomplete", "good"] }).map(({ taskId, id }) => `${taskId}/${id}`)).toEqual(["notes/good", "notes/incomplete"]);
    expect(expandCases(suite, { cases: ["good"] }).map(({ taskId }) => taskId)).toEqual(["notes", "other"]);
  });

  test("an unknown task fails, naming the declared tasks", () => {
    expect(() => expandCases(suite, { only: "missing" })).toThrow(/no task with id missing; the calibration file declares notes, other/);
  });

  test("a case ID that is not in the selected tasks fails", () => {
    expect(() => expandCases(suite, { only: "other", cases: ["imprecise"] })).toThrow(/no case imprecise in task other/);
  });
});

const judged = (accurate: boolean, complete: boolean, short = true): Judgment => ({
  kind: "scored",
  blindId: "b",
  checks: { accurate: { passed: accurate, reason: "a" }, complete: { passed: complete, reason: "c" }, short: { passed: short, reason: "s" } },
  report: { response: "{}", model: { providerID: "azure", id: "model", variant: "" }, costUSD: 0, tokens: { input: 0, output: 0, reasoning: 0 } },
});
const verdict = (expectation: CalibrationExpectation, judgment: Judgment) => evaluateExpectation(rubric, expectation, judgment).kind;

describe("evaluateExpectation", () => {

  test.each([
    { expect: { kind: "pass" }, matches: [judged(true, true, false)], mismatches: [judged(false, true), judged(true, false)] },
    { expect: { kind: "fail" }, matches: [judged(false, true), judged(true, false), judged(false, false)], mismatches: [judged(true, true, false)] },
    { expect: { kind: "fail-precision" }, matches: [judged(false, true)], mismatches: [judged(true, true), judged(true, false), judged(false, false)] },
    { expect: { kind: "fail-recall" }, matches: [judged(true, false)], mismatches: [judged(true, true), judged(false, true), judged(false, false)] },
    { expect: { kind: "checks", checks: { accurate: true, short: false } }, matches: [judged(true, false, false)], mismatches: [judged(true, true, true), judged(false, true, false)] },
  ] satisfies Array<{ expect: CalibrationExpectation; matches: Array<Judgment>; mismatches: Array<Judgment> }>)("$expect.kind matches only the judgments that meet it", ({ expect: expectation, matches, mismatches }) => {
    expect(matches.map((judgment) => verdict(expectation, judgment))).toEqual(matches.map(() => "matched"));
    expect(mismatches.map((judgment) => verdict(expectation, judgment))).toEqual(mismatches.map(() => "mismatched"));
  });

  test("a mismatch names each check that went the wrong way, with the judge's reason", () => {
    expect(evaluateExpectation(rubric, { kind: "fail-precision" }, judged(true, false))).toEqual({
      kind: "mismatched",
      mismatches: ["expected a required precision check to fail; every one passed", "expected required recall check complete to pass; it failed: c"],
    });
  });

  test("an error judgment is an error verdict", () => {
    expect(evaluateExpectation(rubric, { kind: "pass" }, { kind: "error", blindId: "b", error: "the provider is down" })).toEqual({ kind: "error", error: "the provider is down" });
  });
});

const result = (caseVerdict: CalibrationVerdict): CalibrationCaseResult => ({
  taskId: "notes", caseId: "good", expect: { kind: "pass" }, verdict: caseVerdict, judgment: { kind: "error", blindId: "b", error: "e" }, costUSD: 0,
});

describe("summarizeCalibration", () => {
  const matched = result({ kind: "matched" });

  test("is calibrated when every case matched within the budget", () => {
    expect(summarizeCalibration(model, [matched, matched], { budgetUSD: 1, spentUSD: 0.5, stopped: false })).toMatchObject({ calibrated: true, totals: { cases: 2, matched: 2, mismatched: 0, errors: 0, overBudget: false } });
  });

  test.each([
    { name: "a mismatch", results: [matched, result({ kind: "mismatched", mismatches: ["m"] })], spentUSD: 0, stopped: false },
    { name: "an error", results: [matched, result({ kind: "error", error: "e" })], spentUSD: 0, stopped: false },
    { name: "a stop", results: [matched], spentUSD: 0, stopped: true },
    { name: "spending past the budget", results: [matched], spentUSD: 1.5, stopped: false },
  ])("is not calibrated after $name", ({ results, spentUSD, stopped }) => {
    expect(summarizeCalibration(model, results, { budgetUSD: 1, spentUSD, stopped }).calibrated).toBe(false);
  });
});

describe("loadCalibrationSuite", () => {
  test("a file that is not JSON fails, naming the file", async () => {
    await expect(loadCalibrationSuite("/c.json", async () => "{ not json")).rejects.toThrow(/\/c\.json is not valid JSON/);
  });

  test("a file that is not a calibration suite fails, naming the file and the problem", async () => {
    await expect(loadCalibrationSuite("/c.json", async () => JSON.stringify({ model, tasks: {} }))).rejects.toThrow(/\/c\.json is not a valid calibration file:[\s\S]*at least one task/);
  });
});

describe("runCalibration", () => {
  test("judges every case, compares it with its expectation and logs each verdict", async () => {
    const judge = fakeJudge();
    const log = progress();
    const result = await runCalibration(model, expandCases(suite, { only: "notes" }), limits(), { judge: judge.caller, progress: log.stream });
    expect(result).toMatchObject({ model, calibrated: true, totals: { cases: 3, matched: 3, stopped: false, overBudget: false } });
    expect(result.totals.spentUSD).toBeCloseTo(0.003);
    expect(result.results.map(({ caseId, verdict }) => [caseId, verdict.kind])).toEqual([["good", "matched"], ["imprecise", "matched"], ["incomplete", "matched"]]);
    expect(log.lines.filter((line) => line.msg === "case judged").map((line) => line.caseId)).toEqual(expect.arrayContaining(["good", "imprecise", "incomplete"]));
  });

  test("runs at most `concurrency` judgments at once", async () => {
    const judge = fakeJudge(0, () => new Promise<void>((resolve) => { setImmediate(resolve); }));
    await runCalibration(model, expandCases(suite, {}), limits({ concurrency: 2 }), { judge: judge.caller, progress: progress().stream });
    expect(judge.prompts).toHaveLength(4);
    expect(judge.maxRunning()).toBe(2);
  });

  test("once the recorded cost passes the budget, no new case is judged", async () => {
    const judge = fakeJudge(0.003);
    const result = await runCalibration(model, expandCases(suite, {}), limits({ budgetUSD: 0.004, concurrency: 1 }), { judge: judge.caller, progress: progress().stream });
    expect(judge.prompts).toHaveLength(2);
    expect(result.results.map(({ verdict }) => verdict.kind)).toEqual(["matched", "matched", "error", "error"]);
    expect(result).toMatchObject({ calibrated: false, totals: { errors: 2, overBudget: true } });
  });

  test("an aborted signal judges no case", async () => {
    const judge = fakeJudge();
    const stop = new AbortController();
    stop.abort();
    const result = await runCalibration(model, expandCases(suite, {}), limits({ signal: stop.signal }), { judge: judge.caller, progress: progress().stream });
    expect(judge.prompts).toEqual([]);
    expect(result).toMatchObject({ calibrated: false, totals: { errors: 4, stopped: true, spentUSD: 0 } });
  });
});

/** Effects reading `file` as the suite, recording the interrupt handler and whether it was removed. */
function calibrationEffects(file = JSON.stringify(suiteInput)) {
  const interrupts: Array<() => void> = [];
  const removed: Array<boolean> = [];
  const value: CalibrationEffects = {
    read: async (path) => {
      expect(path).toBe("/calibration.json");
      return file;
    },
    progress: progress().stream,
    onInterrupt: (interrupt) => {
      interrupts.push(interrupt);
      return () => void removed.push(true);
    },
  };
  return { value, interrupts, removed };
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

describe("calibrate", () => {
  test("judges every case through one host for the file's model, releases it and prints the result once", async () => {
    const judge = fakeJudge();
    const host = hosts(judge.caller);
    const printed: Array<string> = [];
    const run = calibrationEffects();
    const result = await calibrate({ file: "/calibration.json", budgetUSD: 1 }, host.open, (line) => printed.push(line), run.value);
    expect(host.opened).toEqual([model]);
    expect(host.released()).toBe(1);
    expect(judge.prompts).toHaveLength(4);
    expect(printed.map((line) => JSON.parse(line) as unknown)).toEqual([result]);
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
    const result = await calibrate({ file: "/calibration.json", budgetUSD: 1, concurrency: 1 }, host.open, () => {}, run.value);
    expect(calls).toBe(2);
    expect(result.results.map(({ verdict }) => verdict)).toEqual([
      { kind: "matched" },
      { kind: "error", error: "cancelled call" },
      { kind: "error", error: expect.stringMatching(/^not started/) },
      { kind: "error", error: expect.stringMatching(/^not started/) },
    ]);
    expect(result.totals.stopped).toBe(true);
    expect(host.released()).toBe(1);
  });

  test.each([
    { name: "an unknown task", selection: { only: "missing" }, message: /no task with id missing/ },
    { name: "an unknown case", selection: { cases: ["missing"] }, message: /no case missing/ },
  ])("$name fails before opening a host", async ({ selection, message }) => {
    const host = hosts(fakeJudge().caller);
    await expect(calibrate({ file: "/calibration.json", budgetUSD: 1, ...selection }, host.open, () => {}, calibrationEffects().value)).rejects.toThrow(message);
    expect(host.opened).toEqual([]);
  });

  test("an invalid calibration file fails before opening a host", async () => {
    const host = hosts(fakeJudge().caller);
    await expect(calibrate({ file: "/calibration.json", budgetUSD: 1 }, host.open, () => {}, calibrationEffects("[]").value)).rejects.toThrow(/not a valid calibration file/);
    expect(host.opened).toEqual([]);
  });
});
