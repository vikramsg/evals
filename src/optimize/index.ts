/**
 * Context search with GEPA and ACE optimizers that call the optimizer model through OpenCode.
 *
 * GEPA rewrites editable context files; ACE appends a learned playbook to one file. Both learn from fresh sandboxed
 * trials and blind judgments, remembering each (context, example) they score. A trial scores the fraction of required
 * checks it passed, so an optimizer sees partial progress before any trial passes.
 *
 * The first failure, including an incomplete score, an invalid optimizer reply or a spent budget, ends the search: no
 * trial or model call starts after it, and `optimizeContext` rejects with it.
 *
 * The search also halts once a context, the starting one or a proposal, passes every search trial: nothing can score
 * higher, so no trial or optimizer model call starts after it and `optimizeContext` returns what was scored.
 */
import type { Context, ContextChange, ContextOptimization, ContextScore, FileEdit, OptimizationResult, Proposal, ProposalResult, TrialFeedback } from "../models.ts";
import { parseJson } from "../json.ts";
import { jsonReplyInstruction, unfence } from "../model-calls.ts";
import type { ModelCaller } from "../model-calls.ts";
import { optimizeWithAce } from "./ace.ts";
import { optimizeWithGepa } from "./gepa.ts";
import type { EvaluateTexts, Example, StructuredCaller } from "./shared.ts";

export type { Example } from "./shared.ts";

export type SearchDeps = {
  /**
   * Runs fresh search trials of `proposal`, or of the starting context when it is null, one per example, and judges
   * them blind. A scored result lists its feedback in the order of `examples`.
   */
  evaluate(proposal: Proposal | null, examples: ReadonlyArray<Example>): Promise<ContextScore>;
  /** Calls the optimizer model. */
  model: ModelCaller;
  /** False once no more paid work may start: the run was stopped or its budget is spent. */
  admit(): boolean;
  /** Records the cost of one optimizer model call. */
  spend(costUSD: number): void;
  /** Paths a proposal must not name, so that learned guidance stays general. */
  taskPaths: ReadonlyArray<string>;
};


type Evaluation = { proposal: Proposal | null; examples: Map<string, TrialFeedback> };
type SearchProgress = {
  halt?: { kind: "failed"; error: Error } | { kind: "perfect" } | { kind: "capped" };
  cost: OptimizationResult["cost"];
  evaluated: Map<string, Evaluation>;
};

const exampleKey = ({ task, slot }: Example) => JSON.stringify([task, slot]);

/** Why a generated text cannot be a context file, or undefined when it can. */
function proposalProblem(value: string, taskPaths: ReadonlyArray<string>): string | undefined {
  const named = taskPaths.find((path) => value.includes(path));
  if (named !== undefined) {
    return `It names ${named}, a path specific to the task. Write guidance that holds for any change.`;
  }
  return undefined;
}

/**
 * Selects the proposal with the highest search score, the first generated on ties, among those that score strictly
 * higher than the starting context; undefined when none does. Scores within 1e-9 of each other are equal.
 */
function selectProposal(startingScore: number, proposals: ReadonlyArray<ProposalResult>): ProposalResult | undefined {
  // Equal means of fractional trial scores, such as of 0.3, 0.2 and 0.1 and of 0.1, 0.2 and 0.3, differ in their last
  // bits after floating-point summation, which would break ties by summation order.
  const tolerance = 1e-9;
  return proposals.reduce<ProposalResult | undefined>((best, result) => (result.score > (best?.score ?? startingScore) + tolerance ? result : best), undefined);
}

function changeOf(contexts: ReadonlyArray<Context>, texts: ReadonlyArray<string>, description: string): ContextChange | null {
  const edits = contexts.flatMap((context, index): Array<FileEdit> => {
    const text = texts[index] ?? context.content;
    if (text === context.content) {
      return [];
    }
    return [{ kind: "modify", path: context.path, find: context.content, replace: text }];
  });
  return edits.length === 0 ? null : { description, edits };
}

/** Halts the search as failed with `error`, unless it already failed, and throws the failure. */
function failSearch(progress: SearchProgress, error: Error): never {
  progress.halt ??= { kind: "failed", error };
  throw progress.halt.kind === "failed" ? progress.halt.error : error;
}

/** The record of `texts`, made on first sight; texts that change the contexts count as the next proposal. */
function entryFor({ progress, texts, contexts, maxProposals, description }: {
  progress: SearchProgress;
  texts: ReadonlyArray<string>;
  contexts: ReadonlyArray<Context>;
  maxProposals: number;
  description: string;
}): Evaluation {
  const { evaluated } = progress;
  const key = JSON.stringify(texts);
  const known = evaluated.get(key);
  if (known) {
    return known;
  }
  const change = changeOf(contexts, texts, description);
  const proposals = [...evaluated.values()].filter((value) => value.proposal !== null).length;
  if (change && proposals >= maxProposals) {
    failSearch(progress, new Error(`the optimizer asked to evaluate more than ${maxProposals} proposals`));
  }
  const entry: Evaluation = { proposal: change ? { id: `p${proposals + 1}`, contextChange: change } : null, examples: new Map() };
  evaluated.set(key, entry);
  return entry;
}

/** What scoring a search's texts runs under: its optimization, how many examples it has, its trials and budget, and its progress. */
type SearchScoring = {
  optimization: ContextOptimization;
  exampleCount: number;
  deps: Pick<SearchDeps, "admit" | "evaluate">;
  progress: SearchProgress;
};

/** Runs trials of `entry` on `missing` and records their feedback and cost, halting on a perfect score or ACE's cap. */
async function scoreMissing({ optimization, exampleCount, deps, progress }: SearchScoring, entry: Evaluation, missing: ReadonlyArray<Example>): Promise<void> {
  if (!deps.admit()) {
    failSearch(progress, new Error("not started: the run was stopped or the budget was spent"));
  }
  const score = await deps.evaluate(entry.proposal, missing).catch((error: unknown) => failSearch(progress, error instanceof Error ? error : new Error(String(error))));
  progress.cost.searchUSD += score.costUSD;
  progress.cost.trials += missing.length;
  if (score.kind === "incomplete") {
    failSearch(progress, new Error(`search trials are incomplete: ${score.errors.join("; ")}`));
  }
  missing.forEach((example, index) => {
    entry.examples.set(exampleKey(example), score.feedback[index] ?? failSearch(progress, new Error(`no feedback for ${exampleKey(example)}`)));
  });
  if (entry.examples.size === exampleCount && [...entry.examples.values()].every((feedback) => feedback.passed)) {
    progress.halt ??= { kind: "perfect" };
  } else if (optimization.optimizer === "ace" && progress.evaluated.size === optimization.maxProposals + 1) {
    progress.halt ??= { kind: "capped" };
  }
}

/**
 * Scores texts on examples, running fresh trials only for (text, example) pairs not yet scored. `description` names
 * the optimizer in each proposal's change.
 */
function proposalEvaluator(
  optimization: ContextOptimization,
  { contexts, exampleCount, description }: { contexts: ReadonlyArray<Context>; exampleCount: number; description: string },
  deps: Pick<SearchDeps, "admit" | "evaluate">,
  progress: SearchProgress,
): EvaluateTexts {
  const { evaluated } = progress;
  const scoring: SearchScoring = { optimization, exampleCount, deps, progress };
  return async (texts, batch) => {
    if (progress.halt?.kind === "failed") {
      throw progress.halt.error;
    }
    const examples = [...new Map(batch.map((example) => [exampleKey(example), { task: example.task, slot: example.slot }])).values()];
    const missing = examples.filter((example) => !evaluated.get(JSON.stringify(texts))?.examples.has(exampleKey(example)));
    if (missing.length > 0 && progress.halt) {
      throw new Error("not started: the search already ended");
    }
    const entry = entryFor({ progress, texts, contexts, maxProposals: optimization.maxProposals, description });
    if (missing.length > 0) {
      await scoreMissing(scoring, entry, missing);
    }
    return batch.map((example) => entry.examples.get(exampleKey(example)) ?? failSearch(progress, new Error(`no feedback for ${exampleKey(example)}`)));
  };
}

/** The scores of every evaluated text, and the proposal selected among them. */
function collectScores({ evaluated, cost }: SearchProgress, rejected: Array<string>): OptimizationResult {
  const scored = [...evaluated.values()].map(({ proposal, examples: judged }) => {
    const feedback = [...judged.values()];
    return { proposal, score: feedback.reduce((sum, trial) => sum + trial.score, 0) / feedback.length, feedback };
  });
  const starting = scored.find((entry) => entry.proposal === null);
  if (!starting) {
    throw new Error("the optimizer never evaluated the starting context");
  }
  const proposals = scored.flatMap(({ proposal, score, feedback }) => (proposal ? [{ proposal, score, feedback }] : []));
  return {
    starting: { score: starting.score, feedback: starting.feedback },
    proposals,
    rejected,
    selectedChange: selectProposal(starting.score, proposals)?.proposal.contextChange ?? null,
    cost,
  };
}

/**
 * One optimizer model call per question, billed at the cost it reports before its answer is checked. A call refused
 * because the search ended, a failed call and an answer that does not match the schema each end the search.
 */
function structuredCaller(deps: Pick<SearchDeps, "model" | "admit" | "spend">, progress: SearchProgress): StructuredCaller {
  return async (prompt, schema, jsonSchema) => {
    if (progress.halt) {
      throw new Error("not started: the search already ended");
    }
    if (!deps.admit()) {
      failSearch(progress, new Error("not started: the run was stopped or the budget was spent"));
    }
    progress.cost.optimizerCalls += 1;
    try {
      const report = await deps.model(`${prompt}\n\n${jsonReplyInstruction(jsonSchema)}`);
      progress.cost.optimizerUSD += report.costUSD;
      deps.spend(report.costUSD);
      const text = unfence(report.response);
      if (!text.trim()) {
        throw new Error("the reply has no answer text");
      }
      return parseJson(text, schema);
    } catch (error) {
      return failSearch(progress, new Error(`the optimizer model call failed: ${error instanceof Error ? error.message : String(error)}`));
    }
  };
}

/** A validator of proposed texts that records each text it refuses in `rejected`. */
function proposalValidator(taskPaths: SearchDeps["taskPaths"], rejected: Array<string>): (text: string) => string | undefined {
  return (text) => {
    const problem = proposalProblem(text, taskPaths);
    if (problem !== undefined) {
      rejected.push(text);
    }
    return problem;
  };
}

/** Searches the starting context with fresh, blinded trials and selects only a change that improves its score. */
export async function optimizeContext(
  optimization: ContextOptimization,
  search: { problem: string; tasks: ReadonlyArray<{ id: string; prompt: string }> },
  contexts: ReadonlyArray<Context>,
  deps: SearchDeps,
): Promise<OptimizationResult> {
  const progress: SearchProgress = { evaluated: new Map(), cost: { searchUSD: 0, optimizerUSD: 0, trials: 0, optimizerCalls: 0 } };
  const examples = search.tasks.flatMap(({ id, prompt }) =>
    Array.from({ length: optimization.trialsPerProposal }, (_, slot) => ({ task: id, slot, prompt })),
  );
  const description = optimization.optimizer === "ace" ? "Generated by ACE" : "Generated by GEPA";
  const evaluate = proposalEvaluator(optimization, { contexts, exampleCount: examples.length, description }, deps, progress);
  const call = structuredCaller(deps, progress);
  const rejected: Array<string> = [];
  const validate = proposalValidator(deps.taskPaths, rejected);
  try {
    if (optimization.optimizer === "ace") {
      const [context] = contexts;
      if (contexts.length !== 1 || context?.path !== optimization.editablePaths[0]) {
        throw new Error(`ACE needs the starting content of ${optimization.editablePaths[0]}`);
      }
      await optimizeWithAce(optimization.ace, call, examples, { context, evaluate, validate, stopped: () => progress.halt !== undefined });
    } else {
      await optimizeWithGepa(optimization.maxProposals, call, examples.map(({ task, slot }) => ({ task, slot })), { contexts, problem: search.problem, evaluate, validate });
    }
  } catch (error) {
    // A halted search rejects any later trial or model call; what was scored before it stands.
    if (!progress.halt) {
      throw error;
    }
  }
  if (progress.halt?.kind === "failed") {
    throw progress.halt.error;
  }
  return collectScores(progress, rejected);
}
