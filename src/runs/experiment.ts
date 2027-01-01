/**
 * Runs one task's experiment: every trial of the baseline and of each candidate in one shuffled order, a blind
 * judgment of each captured outcome as soon as it is captured, then each candidate's comparison with the shared
 * baseline and its acceptance decision. Also runs one context's search trials for an optimization, judged the same way.
 * Judgments are handed to `freeze` before any judgment is matched to its trial.
 */
import { judgmentCostUSD, passes, requiredCheckScore } from "../judge/judgment.ts";
import type { CandidateResult, CheckSummary, ContextScore, ExperimentResult, HoldoutResult, Judgment, Outcome, Rubric, Trial, TrialFeedback, Variant, VariantSummary } from "../models.ts";
import { settleAll } from "../orchestration.ts";
import { outcomeCostUSD } from "./execution.ts";

type CapturedOutcome = Extract<Outcome, { kind: "captured" }>;

/** A captured outcome without its trial ID, as the judge gets it. */
export type BlindOutcome = Omit<CapturedOutcome, "trialId">;

/** A judgment under the blind ID it was made under. */
type BlindJudgment = { blindId: string; judgment: Judgment };

/** What an experiment compares on: the rubric its outcomes are judged on, its trials per variant and target pass rate. */
export type ExperimentTask = { judgment: Rubric; trialsPerVariant: number; target: number };

/**
 * A trial an earlier invocation of the run already captured, with the scored judgment it got, if any. It does not run
 * again; an unjudged one is judged under a fresh blind ID.
 */
export type PreservedTrial = { outcome: CapturedOutcome; judged?: BlindJudgment };

/** How an experiment's trials run and are judged. Every trial and judgment is requested at once; each bounds its own concurrency. */
export type ExperimentSteps = {
  /** Runs one trial, starting trials in the order they are requested. */
  runTrial: (trial: Trial) => Promise<Outcome>;
  /** Judges one captured outcome under a blind ID. */
  judge: (blindId: string, outcome: BlindOutcome) => Promise<Judgment>;
  /** Persists one trial's judgment as soon as it is made, so a resumed run keeps it. */
  recordJudgment: (trialId: string, judged: BlindJudgment) => Promise<void>;
  /** Persists the judgments; called once, before they are matched to variants. */
  freeze: (judgments: ReadonlyArray<Judgment>) => Promise<void>;
  /** A fresh blind ID, unrelated to the trial or its variant. */
  blindId: () => string;
  /** A uniform number in [0, 1), for shuffling the trial order and the order judgments are frozen in. */
  random: () => number;
};

export type ExperimentRun = {
  trials: Array<Trial>;
  /** Trial IDs in the order they started. */
  order: Array<string>;
  outcomes: Array<Outcome>;
  /** Blind ID to trial ID, for every captured outcome. */
  assignment: Record<string, string>;
  judgments: Array<Judgment>;
  result: ExperimentResult;
};

function shuffle<T extends object>(items: ReadonlyArray<T>, random: () => number): Array<T> {
  const shuffled = [...items];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const [last, picked] = [shuffled[i], shuffled[j]];
    if (last === undefined || picked === undefined) {
      throw new Error("shuffle index out of range");
    }
    [shuffled[i], shuffled[j]] = [picked, last];
  }
  return shuffled;
}

/** How `variant`'s trials scored: passes, pass rate and each check's verdicts. */
function variantSummary(rubric: Rubric, trials: ReadonlyArray<Trial>, { assignment, judgments }: Judged, variant: Variant): VariantSummary {
  const variantOf = new Map(trials.map((trial) => [trial.id, trial.variant]));
  const scored = judgments.filter(
    (judgment): judgment is Extract<Judgment, { kind: "scored" }> =>
      judgment.kind === "scored" && variantOf.get(assignment[judgment.blindId] ?? "") === variant,
  );
  const passed = scored.filter((judgment) => passes(rubric, judgment)).length;
  const count = trials.filter((trial) => trial.variant === variant).length;
  const checks = Object.fromEntries(rubric.checks.map((check): [string, CheckSummary] => {
    const verdicts = scored.flatMap((judgment) => judgment.checks[check.id] ?? []);
    const checkPasses = verdicts.filter((verdict) => verdict.passed).length;
    return [check.id, { required: check.required, ...(check.kind && { kind: check.kind }), scored: verdicts.length, passes: checkPasses }];
  }));
  return { trials: count, scored: scored.length, passes: passed, passRate: scored.length === count ? passed / count : null, checks };
}

/**
 * Compares each candidate with the shared baseline. A trial passes when its judgment passes. Any trial of the candidate
 * or the baseline without a captured outcome or a scored judgment makes that candidate's comparison `incomplete`;
 * otherwise it is `accepted` when its pass rate is strictly higher than the baseline's and at least the target.
 */
function summarize(experimentId: string, task: ExperimentTask, trials: ReadonlyArray<Trial>, judged: Judged): ExperimentResult {
  const { target } = task;
  const baseline = variantSummary(task.judgment, trials, judged, "baseline");
  const names = [...new Set(trials.flatMap((trial) => (trial.variant === "baseline" ? [] : [trial.variant])))];
  const candidates = Object.fromEntries(
    names.map((name): [string, CandidateResult] => {
      const candidate = variantSummary(task.judgment, trials, judged, name);
      const decision = comparePassRates(baseline.passRate, candidate.passRate, target);
      return [name, { ...candidate, decision }];
    }),
  );
  return { experimentId, target, baseline, candidates };
}

function comparePassRates(baseline: number | null, candidate: number | null, target: number): CandidateResult["decision"] {
  if (baseline === null || candidate === null) {
    return "incomplete";
  }
  return candidate > baseline && candidate >= target ? "accepted" : "not-accepted";
}

/** The trials and passes of `summaries` together; a missing summary adds none. */
const pool = (summaries: ReadonlyArray<VariantSummary | undefined>) =>
  summaries.reduce((sum, summary) => ({ trials: sum.trials + (summary?.trials ?? 0), passes: sum.passes + (summary?.passes ?? 0) }), { trials: 0, passes: 0 });

/**
 * Pools the holdout tasks' results per candidate: a candidate is accepted when it passes strictly more holdout trials
 * than the baseline. A holdout task without a complete comparison for the candidate, or without any result for it,
 * makes its decision `incomplete`.
 */
export function poolHoldout(tasks: ReadonlyArray<string>, results: ReadonlyMap<string, ExperimentResult>): HoldoutResult {
  const ran = tasks.map((id) => results.get(id));
  const baseline = pool(ran.map((result) => result?.baseline));
  const names = [...new Set(ran.flatMap((result) => Object.keys(result?.candidates ?? {})))];
  const candidates = Object.fromEntries(
    names.map((name) => {
      const entries = ran.map((result) => result?.candidates[name]);
      const pooled = pool(entries);
      return [name, { ...pooled, decision: holdoutDecision(entries, pooled.passes, baseline.passes) }] as const;
    }),
  );
  return { tasks: [...tasks], baseline, candidates };
}

function holdoutDecision(entries: ReadonlyArray<CandidateResult | undefined>, passes: number, baseline: number): CandidateResult["decision"] {
  if (entries.some((entry) => entry === undefined || entry.decision === "incomplete")) {
    return "incomplete";
  }
  return passes > baseline ? "accepted" : "not-accepted";
}

type Judged = { assignment: Record<string, string>; judgments: Array<Judgment> };

/** A captured outcome's judgment under its blind ID, and the trial it came from, which the judge never sees. */
type Blind = { blindId: string; trialId: string; judgment: Judgment };
/** How one trial ended, with its judgment when it was captured and judged. */
type Ran = { outcome: Outcome; blind?: Blind };

/** Judges a captured outcome under a fresh blind ID and records the judgment. */
async function judgeOutcome({ trialId, ...blind }: CapturedOutcome, steps: ExperimentSteps): Promise<Blind> {
  const blindId = steps.blindId();
  const judgment = await steps.judge(blindId, blind);
  await steps.recordJudgment(trialId, { blindId, judgment });
  return { blindId, trialId, judgment };
}

/**
 * Runs `trial` and, once its outcome is captured, judges it under a fresh blind ID. With `halt`, a trial without an
 * outcome aborts it, and no outcome is judged once it is aborted.
 */
async function runThenJudge(trial: Trial, steps: ExperimentSteps, halt?: AbortController): Promise<Ran> {
  const outcome = await steps.runTrial(trial);
  if (outcome.kind === "error") {
    halt?.abort();
    return { outcome };
  }
  if (halt?.signal.aborted) {
    return { outcome };
  }
  return { outcome, blind: await judgeOutcome(outcome, steps) };
}

/** A preserved trial's outcome, with its judgment kept or, when it has none, made now. */
async function judgePreserved(trial: Trial, { outcome, judged }: PreservedTrial, steps: ExperimentSteps): Promise<Ran> {
  return { outcome, blind: judged ? { ...judged, trialId: trial.id } : await judgeOutcome(outcome, steps) };
}

/** Freezes the judgments of `ran` in a shuffled order, then matches each blind ID to its trial. */
async function freezeBlind(ran: ReadonlyArray<Ran>, steps: ExperimentSteps): Promise<Judged> {
  const blinded = shuffle(ran.flatMap(({ blind }) => (blind ? [blind] : [])), steps.random);
  const judgments = blinded.map(({ judgment }) => judgment);
  await steps.freeze(judgments);
  return { assignment: Object.fromEntries(blinded.map(({ blindId, trialId }) => [blindId, trialId])), judgments };
}

/** The trials of the experiment with ID `experimentId`: `trialsPerVariant` of the baseline and of each of `candidates`. */
export function experimentTrials(experimentId: string, trialsPerVariant: number, candidates: ReadonlyArray<string>): Array<Trial> {
  return ["baseline", ...candidates].flatMap((variant) =>
    Array.from({ length: trialsPerVariant }, (_, index): Trial => ({ id: `${experimentId}-${variant}-${index}`, experimentId, variant, index })),
  );
}

/**
 * Runs the experiment of the task with ID `experimentId`: the baseline and each of `candidates`, or the baseline alone
 * when there are none. How its trials run is up to `steps`. Trials in `preserved` do not run again; they come first in
 * the order, and the others follow shuffled.
 */
export async function runExperiment(
  experimentId: string,
  task: ExperimentTask,
  { candidates, preserved = new Map() }: { candidates: ReadonlyArray<string>; preserved?: ReadonlyMap<string, PreservedTrial> },
  steps: ExperimentSteps,
): Promise<ExperimentRun> {
  const trials = experimentTrials(experimentId, task.trialsPerVariant, candidates);
  const order = [...trials.filter(({ id }) => preserved.has(id)), ...shuffle(trials.filter(({ id }) => !preserved.has(id)), steps.random)];
  const ran = await settleAll(order.map((trial) => {
    const kept = preserved.get(trial.id);
    return kept ? judgePreserved(trial, kept, steps) : runThenJudge(trial, steps);
  }));
  const outcomes = ran.map(({ outcome }) => outcome);
  const { assignment, judgments } = await freezeBlind(ran, steps);
  return { trials, order: order.map((trial) => trial.id), outcomes, assignment, judgments, result: summarize(experimentId, task, trials, { assignment, judgments }) };
}

/**
 * Scores one context's judged search trials for the optimizer: each trial's full response, whether it passed, the
 * fraction of required checks it passed, the judge's reasons for the required checks it failed, and the cost of its
 * sessions and judge calls. Passed and optional checks give no reasons; the judgments keep them. A trial without an
 * outcome or a scored judgment makes the score `incomplete`, never a failure.
 */
function scoreProposal(rubric: Rubric, outcomes: ReadonlyArray<Outcome>, judged: Judged): ContextScore {
  const byTrial = new Map(judged.judgments.map((judgment) => [judged.assignment[judgment.blindId], judgment]));
  const costUSD =
    outcomes.reduce((sum, outcome) => sum + outcomeCostUSD(outcome), 0) +
    judged.judgments.reduce((sum, judgment) => sum + judgmentCostUSD(judgment), 0);
  const errors: Array<string> = [];
  const feedback: Array<TrialFeedback> = [];
  for (const outcome of outcomes) {
    const judgment = byTrial.get(outcome.trialId);
    if (outcome.kind === "error") {
      errors.push(`${outcome.trialId}: ${outcome.error}`);
    } else if (judgment?.kind === "scored") {
      feedback.push(trialFeedback(rubric, outcome, judgment));
    } else {
      errors.push(`${outcome.trialId}: ${judgment?.error ?? "not judged"}`);
    }
  }
  if (errors.length > 0) {
    return { kind: "incomplete", errors, costUSD };
  }
  return { kind: "scored", feedback, costUSD };
}

function trialFeedback(
  rubric: Rubric,
  outcome: Extract<Outcome, { kind: "captured" }>,
  judgment: Extract<Judgment, { kind: "scored" }>,
): TrialFeedback {
  const reasons = rubric.checks.flatMap((check) => {
    const verdict = judgment.checks[check.id];
    return check.required && verdict && !verdict.passed ? [verdict.reason] : [];
  });
  return {
    trialId: outcome.trialId, response: outcome.session.response, reasons,
    passed: passes(rubric, judgment), score: requiredCheckScore(rubric, judgment),
  };
}

/**
 * Runs one context's search trials, judges each captured outcome blind as it is captured, and scores them. A trial
 * without an outcome already makes the score incomplete, so it aborts `halt`, which its search batch shares, and no
 * outcome captured after that is judged. Judgments already made are frozen before they are matched to trials.
 */
export async function evaluateProposal(
  rubric: Rubric,
  trials: ReadonlyArray<Trial>,
  steps: ExperimentSteps,
  halt: AbortController,
): Promise<{ outcomes: Array<Outcome>; judged: Judged; score: ContextScore }> {
  const ran = await settleAll(trials.map((trial) => runThenJudge(trial, steps, halt)));
  const outcomes = ran.map(({ outcome }) => outcome);
  const judged = ran.some(({ blind }) => blind) ? await freezeBlind(ran, steps) : { assignment: {}, judgments: [] };
  return { outcomes, judged, score: scoreProposal(rubric, outcomes, judged) };
}
