import { once } from "node:events";
import { describe, expect, test } from "vitest";
import { evaluateProposal, notCompared, poolHoldout, runExperiment } from "../src/experiment.ts";
import type { BlindOutcome, ExperimentSteps } from "../src/experiment.ts";
import type { CandidateResult, ExperimentResult, Judgment, ModelReport, Outcome, SessionReport, Task, Trial } from "../src/models.ts";

const task: Pick<Task, "judgment" | "experiment"> = {
  judgment: {
    task: "Grade the README.",
    materials: "The change.",
    checks: [
      { id: "good", question: "Is it good?", required: true },
      { id: "short", question: "Is it short?", required: false },
    ],
    example: "A good README.",
  },
  experiment: { trialsPerVariant: 3, target: 2 / 3 },
};
const session: SessionReport = {
  response: "done",
  end: { kind: "finished", outcome: "succeeded" },
  models: [{ providerID: "p", id: "m", variant: "high" }],
  filesRead: [],
  costUSD: 0,
  tokens: { input: 0, output: 0, reasoning: 0 },
};
const report: ModelReport = { response: "{}", model: { providerID: "p", id: "m", variant: "high" }, costUSD: 0, tokens: { input: 0, output: 0, reasoning: 0 } };

/**
 * Fake steps: each trial "writes" a README naming its own trial, and the judge passes an outcome when `passes` holds
 * for that trial. The judge gets no trial ID, so it recovers the trial from the README text.
 */
function fakeSteps(passes: (trial: Trial) => boolean, failTrial?: string) {
  const seen = { judged: [] as Array<{ blindId: string; outcome: BlindOutcome }>, frozen: [] as Array<Array<Judgment>> };
  const trials = new Map<string, Trial>();
  let ids = 0;
  const steps: ExperimentSteps = {
    random: () => 0.5,
    blindId: () => `blind-${ids++}`,
    async runTrial(trial) {
      trials.set(trial.id, trial);
      if (trial.id === failTrial) {
        return { kind: "error", trialId: trial.id, error: "boom" } satisfies Outcome;
      }
      return { kind: "captured", trialId: trial.id, files: { "README.md": `docs ${trial.id}` }, session };
    },
    async judge(blindId, outcome) {
      seen.judged.push({ blindId, outcome });
      const trial = trials.get(outcome.files["README.md"]!.slice("docs ".length))!;
      return { kind: "scored", blindId, checks: { good: { passed: passes(trial), reason: "" }, short: { passed: false, reason: "" } }, report };
    },
    async freeze(judgments) {
      seen.frozen.push([...judgments]);
    },
  };
  return { steps, seen };
}

/** Verdicts for three checks, each reason naming its trial: `b` passes only on trial 1, optional `c` always fails. */
const verdicts = (trialId: string) => ({
  a: { passed: true, reason: `${trialId} passed a` },
  b: { passed: trialId.endsWith("1"), reason: `${trialId} b` },
  c: { passed: false, reason: `${trialId} failed c` },
});

describe("runExperiment", () => {
  test("accepts a candidate whose pass rate is strictly higher and meets the target", async () => {
    const { steps, seen } = fakeSteps((trial) => trial.variant === "manual" || trial.index === 0);
    const run = await runExperiment("demo", task, ["manual"], steps);
    expect(run.result).toMatchObject({ baseline: { passes: 1, passRate: 1 / 3 }, candidates: { manual: { passes: 3, passRate: 1, decision: "accepted" } } });
    expect(seen.frozen).toEqual([run.judgments]);
  });

  test("does not accept equal pass rates, and scores an outcome with no useful edit as a failure", async () => {
    const { steps } = fakeSteps((trial) => trial.index === 0);
    const run = await runExperiment("demo", task, ["manual"], steps);
    expect(run.result).toMatchObject({ baseline: { scored: 3, passes: 1 }, candidates: { manual: { scored: 3, passes: 1, decision: "not-accepted" } } });
  });

  test("compares every candidate with one shared set of baseline trials, each with its own decision", async () => {
    const { steps } = fakeSteps((trial) => trial.variant === "manual" || (trial.variant === "baseline" && trial.index === 0));
    const run = await runExperiment("demo", task, ["manual", "gepa"], steps);
    expect(run.trials.filter((trial) => trial.variant === "baseline")).toHaveLength(3);
    expect(run.result.candidates).toMatchObject({ manual: { decision: "accepted" }, gepa: { passes: 0, decision: "not-accepted" } });
  });

  test("runs the baseline alone when there is no candidate, and decides nothing", async () => {
    const { steps } = fakeSteps(() => true);
    const run = await runExperiment("demo", task, [], steps);
    expect(run.trials.every((trial) => trial.variant === "baseline")).toBe(true);
    expect(run.result).toMatchObject({ baseline: { trials: 3, passes: 3, passRate: 1 }, candidates: {} });
  });

  test("reports an incomplete comparison for a candidate with a trial without an outcome, and for every candidate when the baseline has one", async () => {
    const candidateFails = await runExperiment("demo", task, ["manual", "gepa"], fakeSteps(() => true, "demo-manual-1").steps);
    expect(candidateFails.result.candidates).toMatchObject({ manual: { trials: 3, scored: 2, passRate: null, decision: "incomplete" }, gepa: { decision: "not-accepted" } });
    const baselineFails = await runExperiment("demo", task, ["manual", "gepa"], fakeSteps(() => true, "demo-baseline-1").steps);
    expect(Object.values(baselineFails.result.candidates).map((candidate) => candidate.decision)).toEqual(["incomplete", "incomplete"]);
  });

  test("counts a trial that passes only some required checks as a failure, in the task's decision and the pooled holdout", async () => {
    const rubric = {
      ...task.judgment,
      checks: ["a", "b", "c"].map((id) => ({ id, question: `${id}?`, required: true })),
    };
    const { steps } = fakeSteps(() => true);
    // The candidate passes two of three required checks in every trial; the baseline passes all three in one.
    steps.judge = async (blindId, outcome) => {
      const trialId = outcome.files["README.md"]!.slice("docs ".length);
      return { kind: "scored", blindId, checks: { a: { passed: true, reason: "" }, b: { passed: true, reason: "" }, c: { passed: trialId === "demo-baseline-0", reason: "" } }, report };
    };
    const run = await runExperiment("demo", { ...task, judgment: rubric }, ["gepa"], steps);
    expect(run.result).toMatchObject({ baseline: { passes: 1 }, candidates: { gepa: { scored: 3, passes: 0, passRate: 0, decision: "not-accepted" } } });
    expect(poolHoldout(["demo"], new Map([["demo", run.result]])).candidates.gepa).toEqual({ trials: 3, passes: 0, decision: "not-accepted" });
  });

  test("reports each check's passes over each variant's scored trials, with its required and kind", async () => {
    const checks = [
      { id: "good", question: "Is it good?", required: true, kind: "recall" as const },
      { id: "short", question: "Is it short?", required: false, kind: "precision" as const },
    ];
    const { steps } = fakeSteps((trial) => trial.variant === "manual" || trial.index === 0, "demo-baseline-2");
    const run = await runExperiment("demo", { ...task, judgment: { ...task.judgment, checks } }, ["manual"], steps);
    expect(run.result.baseline.checks).toEqual({
      good: { required: true, kind: "recall", scored: 2, passes: 1 },
      short: { required: false, kind: "precision", scored: 2, passes: 0 },
    });
    expect(run.result.candidates.manual?.checks).toEqual({
      good: { required: true, kind: "recall", scored: 3, passes: 3 },
      short: { required: false, kind: "precision", scored: 3, passes: 0 },
    });
  });

  test("judges a captured outcome while the task's other trials still run, and freezes every judgment once all end", async () => {
    const { steps } = fakeSteps(() => true);
    const events: Array<string> = [];
    const candidateMayEnd = Promise.withResolvers<void>();
    const [run, judge] = [steps.runTrial, steps.judge];
    steps.runTrial = async (trial) => {
      if (trial.variant === "manual") {
        await candidateMayEnd.promise;
      }
      events.push(`ended ${trial.id}`);
      return run(trial);
    };
    steps.judge = async (blindId, outcome) => {
      events.push(`judged ${outcome.files["README.md"]}`);
      candidateMayEnd.resolve();
      return judge(blindId, outcome);
    };
    steps.freeze = async (judgments) => void events.push(`froze ${judgments.length}`);
    const ran = await runExperiment("demo", { ...task, experiment: { trialsPerVariant: 1, target: 1 } }, ["manual"], steps);
    expect(events).toEqual(["ended demo-baseline-0", "judged docs demo-baseline-0", "ended demo-manual-0", "judged docs demo-manual-0", "froze 2"]);
    expect(ran.result.candidates.manual?.decision).toBe("not-accepted");
  });

  test("gives the judge a blind ID and no trial ID", async () => {
    const { steps, seen } = fakeSteps(() => true);
    await runExperiment("demo", task, ["manual"], steps);
    for (const judged of seen.judged) {
      expect("trialId" in judged.outcome).toBe(false);
      expect(judged.blindId).toMatch(/^blind-\d+$/);
    }
  });
});

describe("evaluateProposal", () => {
  const trials = [0, 1].map((index): Trial => ({ id: `demo-search-p1-${index}`, experimentId: "demo-search", variant: "candidate", index }));

  test("gives each trial its response and only the reasons of failed required checks, after freezing every judgment", async () => {
    const rubric = {
      ...task.judgment,
      checks: [
        { id: "a", question: "A?", required: true },
        { id: "b", question: "B?", required: true },
        { id: "c", question: "C?", required: false },
      ],
    };
    const { steps, seen } = fakeSteps(() => true);
    steps.judge = async (blindId, outcome) => ({ kind: "scored", blindId, checks: verdicts(outcome.files["README.md"]!.slice("docs ".length)), report });
    const { judged, score } = await evaluateProposal(rubric, trials, steps, new AbortController());
    expect(seen.frozen).toEqual([judged.judgments]);
    expect(judged.judgments).toHaveLength(2);
    for (const judgment of judged.judgments) {
      expect(judgment).toMatchObject({ kind: "scored", checks: verdicts(judged.assignment[judgment.blindId]!) });
    }
    expect(score).toEqual({
      kind: "scored",
      costUSD: 0,
      feedback: [
        { trialId: "demo-search-p1-0", passed: false, score: 0.5, response: "done", reasons: ["demo-search-p1-0 b"] },
        { trialId: "demo-search-p1-1", passed: true, score: 1, response: "done", reasons: [] },
      ],
    });
  });

  test("reports a trial without an outcome as incomplete, not as a failure, halts its batch and judges no outcome captured after it", async () => {
    const { steps, seen } = fakeSteps(() => true, "demo-search-p1-0");
    const halt = new AbortController();
    const run = steps.runTrial;
    // The second trial ends only once the first, without an outcome, has halted the batch.
    steps.runTrial = async (trial) => (trial.index === 1 && await once(halt.signal, "abort"), run(trial));
    const { score } = await evaluateProposal(task.judgment, trials, steps, halt);
    expect(score).toMatchObject({ kind: "incomplete", errors: ["demo-search-p1-0: boom", "demo-search-p1-1: not judged"] });
    expect(seen.judged).toEqual([]);
    expect(seen.frozen).toEqual([]);
  });

  test("judges nothing once a sibling task of its search batch has halted it", async () => {
    const { steps, seen } = fakeSteps(() => true);
    const halt = new AbortController();
    halt.abort();
    const { score } = await evaluateProposal(task.judgment, trials, steps, halt);
    expect(score).toMatchObject({ kind: "incomplete", errors: ["demo-search-p1-0: not judged", "demo-search-p1-1: not judged"] });
    expect(seen.judged).toEqual([]);
  });

  test("counts the cost of a trial that ended without an outcome in the search score", async () => {
    const { steps } = fakeSteps(() => true);
    steps.runTrial = async (trial) => ({ kind: "error", trialId: trial.id, error: "a stand-in met a command it does not simulate", costUSD: 0.25 });
    const { score } = await evaluateProposal(task.judgment, trials, steps, new AbortController());
    expect(score).toMatchObject({ kind: "incomplete", costUSD: 0.5 });
  });
});

const summary = (passes: number) => ({ trials: 3, scored: 3, passes, passRate: passes / 3, checks: {} });
const resultOf = (experimentId: string, baseline: number, candidate: number | CandidateResult, decision: CandidateResult["decision"] = "not-accepted"): ExperimentResult => ({
  experimentId,
  target: 2 / 3,
  baseline: summary(baseline),
  candidates: { gepa: typeof candidate === "number" ? { ...summary(candidate), decision } : candidate },
});

describe("poolHoldout", () => {
  test("accepts only when the candidate passes strictly more pooled holdout trials, whatever each task decided", () => {
    const results = new Map([
      ["a", resultOf("a", 0, 2)],
      ["b", resultOf("b", 2, 1)],
      ["c", resultOf("c", 1, 1)],
      ["d", resultOf("d", 3, 0)],
    ]);
    expect(poolHoldout(["a", "b", "c"], results)).toEqual({ tasks: ["a", "b", "c"], baseline: { trials: 9, passes: 3 }, candidates: { gepa: { trials: 9, passes: 4, decision: "accepted" } } });
    expect(poolHoldout(["a", "d"], results).candidates.gepa?.decision).toBe("not-accepted");
  });

  test("is incomplete when a holdout task's comparison is incomplete or the task never ran", () => {
    const results = new Map([["a", resultOf("a", 0, 3)], ["b", resultOf("b", 0, 3, "incomplete")]]);
    expect(poolHoldout(["a", "b"], results).candidates.gepa?.decision).toBe("incomplete");
    expect(poolHoldout(["a", "missing"], results).candidates.gepa?.decision).toBe("incomplete");
  });

  test("does not accept holdout tasks whose search selected no change, and is incomplete when only some were compared", () => {
    const results = new Map([["a", resultOf("a", 0, notCompared)], ["b", resultOf("b", 0, notCompared)], ["c", resultOf("c", 0, 3, "accepted")]]);
    expect(poolHoldout(["a", "b"], results).candidates.gepa?.decision).toBe("not-accepted");
    expect(poolHoldout(["a", "c"], results).candidates.gepa?.decision).toBe("incomplete");
  });
});
