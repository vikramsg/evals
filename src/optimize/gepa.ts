/**
 * GEPA (https://arxiv.org/abs/2507.19457) over context files, deterministic for the same replies and feedback:
 *
 * - the starting texts are scored on the Pareto set, the first 60 examples;
 * - each round picks a parent from the per-example fronts and one file to rewrite, drawing from a fixed-seed xorshift
 *   generator; a critic call summarizes the general failure pattern in the parent's feedback, and up to
 *   two proposal calls rewrite the file seeing the critic's summary in place of the trials' replies and the judges'
 *   reasons, a rejected proposal's problem going into the next attempt;
 * - a child that scores a higher sum than its parent on every example is accepted and scored on the Pareto set;
 * - after an accepted child, a merge of two candidates with a common ancestor may be tried, at most 5 times;
 * - the search stops after `maxProposals` rounds, as many rounds without a growing Pareto front, or once the
 *   evaluation budget of `examples × (1 + 5 × maxProposals)` remembered scores is spent.
 *
 * There is one objective, so the Pareto front improves only when it grows.
 */
import { z } from "zod";
import type { Context, TrialFeedback } from "../models.ts";

/** One search example: a trial slot of one searched task. */
export type Example = { task: string; slot: number };
/** Scores `texts`, one per context in order, on each example of `batch`, returning feedback in the order of `batch`. */
export type EvaluateTexts = (texts: ReadonlyArray<string>, batch: ReadonlyArray<Example>) => Promise<Array<TrialFeedback>>;
/** Asks the optimizer model one question whose answer must match `schema`, and returns the parsed answer. */
export type StructuredCaller = <T>(prompt: string, schema: z.ZodType<T>, jsonSchema: object) => Promise<T>;

type Prediction = { review: string; judgeReasons: Array<string> };
type Config = Record<string, string>;
type Target = { id: string; current: string; description: string; validate: (value: string) => string | undefined };
type Tuple = { input: Example; prediction: Prediction; score: number };
type BatchEvaluation = { rows: Array<Tuple>; scalars: Array<number>; sum: number; average: number };
type Candidate = { cfg: Config; parent: number | undefined; score: number };
type BanditState = { proposals: number; accepts: number; lastAcceptIter: number; stagnation: number };

const CriticReply = z.object({ feedbackSummary: z.string() });
const ProposalReply = z.object({ newValue: z.string() });
const criticSchema = z.toJSONSchema(CriticReply, { target: "draft-7" });
const proposalSchema = z.toJSONSchema(ProposalReply, { target: "draft-7" });

const componentKey = (path: string) => `context:${path}`;
const constraints =
  "Return the whole file. State general principles and reconcile conflicting guidance so the change helps on any task in this repository. Do not name files, features, commands, flags, numbers or wording from the change the agent worked on, and do not encode task-specific rules using synonyms.";
// Three minibatches of 20 examples.
const paretoSetSize = 60;
const mergeMax = 5;

const average = (values: ReadonlyArray<number>) => (values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length);

/** A prompt for one optimizer role: what the role does, then each input under its name and meaning. */
function rolePrompt(task: string, inputs: ReadonlyArray<{ name: string; meaning: string; value: unknown }>): string {
  const sections = inputs.flatMap(({ name, meaning, value }) => {
    if (value === undefined) {
      return [];
    }
    const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    return [`## \`${name}\`: ${meaning}\n\n${text}`];
  });
  return [task, ...sections].join("\n\n");
}

/** A xorshift32 generator with a fixed seed: each call returns the next number in [0, 1). */
function xorshift(): () => number {
  let state = 123_456_789;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4_294_967_296;
  };
}

/** The bandit state of file `id`; a fresh, unrecorded one for a file the picker does not track. */
function banditState(states: ReadonlyMap<string, BanditState>, id: string): BanditState {
  return states.get(id) ?? { proposals: 0, accepts: 0, lastAcceptIter: -1, stagnation: 0 };
}

/** Picks the file to rewrite: the only one, or by a bandit over each file's proposals, accepts and staleness. */
function componentPicker(targets: ReadonlyArray<Target>) {
  const states = new Map(targets.map((target): [string, BanditState] => [target.id, { proposals: 0, accepts: 0, lastAcceptIter: -1, stagnation: 0 }]));
  return {
    pick(iteration: number, rand: () => number): Target {
      const [only] = targets;
      if (targets.length === 1 && only) {
        return only;
      }
      const last = targets.at(-1);
      if (!last) {
        throw new Error("GEPA needs a context file to rewrite");
      }
      if (rand() < 0.1) {
        return targets[Math.floor(rand() * targets.length)] ?? last;
      }
      const totalProposals = Math.max(1, [...states.values()].reduce((sum, state) => sum + state.proposals, 0));
      const weights = targets.map((target) => {
        const state = banditState(states, target.id);
        const acceptRate = state.proposals === 0 ? 0 : state.accepts / state.proposals;
        const staleBoost = state.lastAcceptIter < 0 ? Math.min(iteration + 1, 10) : Math.min(iteration - state.lastAcceptIter, 10);
        return 1.4 * (1 - acceptRate) + 0.8 * state.stagnation + 0.2 * staleBoost - 0.7 * (state.proposals / totalProposals);
      });
      const max = Math.max(...weights);
      const exp = weights.map((weight) => Math.exp(weight - max));
      let threshold = rand() * exp.reduce((sum, weight) => sum + weight, 0);
      for (const [index, weight] of exp.entries()) {
        threshold -= weight;
        if (threshold <= 0) {
          return targets[index] ?? last;
        }
      }
      return last;
    },
    recordProposal(id: string) {
      banditState(states, id).proposals += 1;
    },
    recordResult(id: string, accepted: boolean, iteration: number) {
      const state = banditState(states, id);
      if (accepted) {
        state.accepts += 1;
        state.lastAcceptIter = iteration;
        state.stagnation = 0;
      } else {
        state.stagnation += 1;
      }
    },
  };
}

/** Whether every front that holds `program` also holds one of `others`. */
function isDominated(fronts: ReadonlyArray<Set<number>>, program: number, others: ReadonlySet<number>): boolean {
  return fronts.every((front) => !front.has(program) || [...others].some((other) => front.has(other)));
}

/**
 * Keeps only programs that some example's front needs: a program is dropped, lowest aggregate score first, while every
 * front that holds it also holds another remaining program.
 */
function removeDominated(fronts: ReadonlyArray<Set<number>>, scores: ReadonlyArray<number>): Array<Set<number>> {
  const sorted = [...new Set(fronts.flatMap((front) => [...front]))].sort((a, b) => (scores[a] ?? 0) - (scores[b] ?? 0));
  const dominated = new Set<number>();
  let progress = true;
  while (progress) {
    progress = false;
    for (const program of sorted) {
      if (!dominated.has(program) && isDominated(fronts, program, new Set(sorted.filter((other) => other !== program && !dominated.has(other))))) {
        dominated.add(program);
        progress = true;
        break;
      }
    }
  }
  return fronts.map((front) => new Set([...front].filter((program) => !dominated.has(program))));
}

/** Samples a parent in proportion to how many reduced example fronts it is on. */
function selectParent(fronts: ReadonlyArray<Set<number>>, scores: ReadonlyArray<number>, rand: () => number): number {
  const frequency = new Map<number, number>();
  for (const front of removeDominated(fronts, scores)) {
    for (const program of front) {
      frequency.set(program, (frequency.get(program) ?? 0) + 1);
    }
  }
  // Programs enter the sampling list in ascending index order, so the same draw picks the same parent.
  const sampling = [...frequency.entries()].sort(([a], [b]) => a - b).flatMap(([program, count]) => Array.from({ length: count }, () => program));
  return sampling.length === 0 ? 0 : (sampling[Math.floor(rand() * sampling.length)] ?? 0);
}

/** The indices of the candidates with the highest score: the Pareto front of one objective. */
const paretoFront = (candidates: ReadonlyArray<Candidate>) => {
  const best = Math.max(...candidates.map(({ score }) => score));
  return candidates.flatMap((candidate, index) => (candidate.score < best ? [] : [index]));
};

function ancestorsOf(candidates: ReadonlyArray<Candidate>, index: number): Array<number> {
  const path: Array<number> = [];
  let current: number | undefined = index;
  while (current !== undefined) {
    path.push(current);
    current = candidates[current]?.parent;
  }
  return path;
}

const configOf = (candidates: ReadonlyArray<Candidate>, index: number): Config => candidates[index]?.cfg ?? {};

/** Merges `i` and `j` file by file: a file one of them changed from their common ancestor comes from that one. */
function mergeConfigs(candidates: ReadonlyArray<Candidate>, i: number, j: number, scores: ReadonlyArray<number>): { cfg: Config; signature: string } {
  const ancestorsOfJ = ancestorsOf(candidates, j);
  const common = ancestorsOf(candidates, i).find((index) => ancestorsOfJ.includes(index)) ?? i;
  const [cfgA, cfgI, cfgJ] = [configOf(candidates, common), configOf(candidates, i), configOf(candidates, j)];
  const preferI = (scores[i] ?? 0) >= (scores[j] ?? 0);
  const cfg: Config = {};
  const picks: Array<"i" | "j"> = [];
  for (const key of [...new Set([...Object.keys(cfgA), ...Object.keys(cfgI), ...Object.keys(cfgJ)])].sort()) {
    const [pick, value] = mergeFile(cfgA[key], cfgI[key], cfgJ[key], preferI);
    cfg[key] = value ?? "";
    picks.push(pick);
  }
  return { cfg, signature: picks.join("|") };
}

/**
 * Which of `i` and `j` one merged file comes from, and its value: the one that changed it from the common ancestor's
 * `pa`, or `i` when neither differs from the other; when both changed it differently, `i` if `preferI`.
 */
function mergeFile(pa: string | undefined, pi: string | undefined, pj: string | undefined, preferI: boolean): ["i" | "j", string | undefined] {
  if (pi === pj) {
    return ["i", pi ?? pa];
  }
  if (pi === pa) {
    return ["j", pj];
  }
  if (pj === pa) {
    return ["i", pi];
  }
  return preferI ? ["i", pi] : ["j", pj];
}

/** Scores configs on example sets until `maxMetricCalls` example scores are spent. */
function metricBudget(contexts: ReadonlyArray<Context>, evaluate: EvaluateTexts, maxMetricCalls: number) {
  let metricCalls = 0;
  return {
    maxMetricCalls,
    spent: () => metricCalls >= Math.max(1, maxMetricCalls),
    /** The config's scores on `set`, or nothing when they would overrun the budget. */
    async evaluate(cfg: Config, set: ReadonlyArray<Example>): Promise<BatchEvaluation | undefined> {
      if (metricCalls + set.length > maxMetricCalls) {
        return undefined;
      }
      const feedback = await evaluate(contexts.map((context) => cfg[componentKey(context.path)] ?? context.content), set);
      metricCalls += set.length;
      const rows = set.map((input, index) => {
        const trial = feedback[index];
        return { input, prediction: { review: trial?.response ?? "", judgeReasons: trial?.reasons ?? [] }, score: trial?.score ?? 0 };
      });
      const scalars = rows.map(({ score }) => score);
      return { rows, scalars, sum: scalars.reduce((sum, score) => sum + score, 0), average: average(scalars) };
    },
  };
}

/** One GEPA search: what every round reads, and the candidates, scores and counters rounds change. */
type Search = {
  readonly call: StructuredCaller;
  /** The problem the context files should address. */
  readonly problem: string;
  readonly rand: () => number;
  readonly examples: ReadonlyArray<Example>;
  readonly paretoSet: ReadonlyArray<Example>;
  readonly picker: ReturnType<typeof componentPicker>;
  readonly budget: ReturnType<typeof metricBudget>;
  readonly candidates: Array<Candidate>;
  /** Each candidate's scores on the Pareto set, by candidate index. */
  readonly perInstanceScores: Array<Array<number>>;
  archiveSize: number;
  /** Rounds since the Pareto front last grew. */
  stagnation: number;
  /** Whether the last round accepted a child, which a merge waits for. */
  lastIterFoundNewProgram: boolean;
  readonly merges: { due: number; tested: number; readonly attempted: Set<string>; readonly compositions: Set<string> };
};

/** Adds a candidate scored on the Pareto set; returns whether the Pareto front grew. */
function addCandidate(search: Search, cfg: Config, parent: number, evaluation: BatchEvaluation): boolean {
  search.candidates.push({ cfg: { ...cfg }, parent, score: evaluation.average });
  search.perInstanceScores.push(evaluation.scalars);
  const before = search.archiveSize;
  search.archiveSize = paretoFront(search.candidates).length;
  return search.archiveSize > before;
}

/** For each example, the candidates with its highest score. */
function instanceFronts(perInstanceScores: ReadonlyArray<ReadonlyArray<number>>): Array<Set<number>> {
  return (perInstanceScores[0] ?? []).map((_, i) => {
    let best = Number.NEGATIVE_INFINITY;
    const front = new Set<number>();
    perInstanceScores.forEach((scores, k) => {
      const value = scores[i] ?? 0;
      if (value > best) {
        best = value;
        front.clear();
        front.add(k);
      } else if (value === best) {
        front.add(k);
      }
    });
    return front;
  });
}

/** One of `values` drawn uniformly with `rand`; undefined when there are none. */
function pickOf<T>(values: ReadonlyArray<T>, rand: () => number): T | undefined {
  return values.length > 0 ? values[Math.floor(rand() * values.length)] : undefined;
}

/**
 * Picks, in up to 10 draws, two candidates on the reduced fronts where neither descends from the other, and a common
 * ancestor that one of them changed a file from, weighted by the ancestors' scores.
 */
function pickMergePair(candidates: ReadonlyArray<Candidate>, fronts: ReadonlyArray<Set<number>>, scores: ReadonlyArray<number>, rand: () => number): { i: number; j: number; a: number } | undefined {
  const mergeCandidates = [...new Set(removeDominated(fronts, scores).flatMap((front) => [...front]))];
  if (mergeCandidates.length < 2) {
    return undefined;
  }
  for (let attempts = 0; attempts < 10; attempts++) {
    let i = pickOf(mergeCandidates, rand) ?? 0;
    let j = pickOf(mergeCandidates, rand) ?? 0;
    if (i === j) {
      continue;
    }
    if (j < i) {
      [i, j] = [j, i];
    }
    const ancestorsI = new Set(ancestorsOf(candidates, i));
    const ancestorsJ = new Set(ancestorsOf(candidates, j));
    if (ancestorsI.has(j) || ancestorsJ.has(i)) {
      continue;
    }
    const desirables = [...ancestorsI].filter((ancestor) => ancestorsJ.has(ancestor) && changesFrom(candidates, ancestor, i, j));
    if (desirables.length > 0) {
      return { i, j, a: weightedPick(desirables, scores, rand) };
    }
  }
  return undefined;
}

/** Whether `i` or `j` changed a file from `ancestor` that the other did not. */
function changesFrom(candidates: ReadonlyArray<Candidate>, ancestor: number, i: number, j: number): boolean {
  const [cfgA, cfgI, cfgJ] = [configOf(candidates, ancestor), configOf(candidates, i), configOf(candidates, j)];
  return [...new Set([...Object.keys(cfgA), ...Object.keys(cfgI), ...Object.keys(cfgJ)])].some(
    (key) => (cfgI[key] === cfgA[key] && cfgJ[key] !== cfgI[key]) || (cfgJ[key] === cfgA[key] && cfgI[key] !== cfgJ[key]),
  );
}

/** One of `indices`, drawn with probability proportional to its score. */
function weightedPick(indices: ReadonlyArray<number>, scores: ReadonlyArray<number>, rand: () => number): number {
  const weights = indices.map((index) => Math.max(1e-9, scores[index] ?? 0));
  let r = rand() * weights.reduce((sum, weight) => sum + weight, 0);
  for (const [index, weight] of weights.entries()) {
    if (r < weight) {
      return indices[index] ?? 0;
    }
    r -= weight;
  }
  return indices.at(-1) ?? 0;
}

/** `k` of `values` drawn without repeats with `rand`, or all of them when there are no more than `k`. */
function pickSome(values: ReadonlyArray<number>, k: number, rand: () => number): Array<number> {
  if (k <= 0 || values.length === 0) {
    return [];
  }
  if (values.length <= k) {
    return [...values];
  }
  const out: Array<number> = [];
  const used = new Set<number>();
  while (out.length < k) {
    const index = Math.floor(rand() * values.length);
    if (!used.has(index)) {
      used.add(index);
      out.push(values[index] ?? 0);
    }
  }
  return out;
}

/**
 * The Pareto-set indices a merge is first scored on: up to 5, drawn evenly from where the first parent leads, where
 * the second leads and where they tie, then from the rest.
 */
function pickMergeSubsample(scoresI: ReadonlyArray<number>, scoresJ: ReadonlyArray<number>, rand: () => number): Array<number> {
  const subsampleSize = 5;
  const all = scoresI.map((_, z) => z);
  const p1 = all.filter((z) => (scoresI[z] ?? 0) > (scoresJ[z] ?? 0));
  const p2 = all.filter((z) => (scoresJ[z] ?? 0) > (scoresI[z] ?? 0));
  const p3 = all.filter((z) => !(p1.includes(z) || p2.includes(z)));
  const each = Math.ceil(subsampleSize / 3);
  const chosen = [...pickSome(p1, Math.min(each, p1.length), rand), ...pickSome(p2, Math.min(each, p2.length), rand)];
  chosen.push(...pickSome(p3, Math.max(0, subsampleSize - chosen.length), rand));
  if (chosen.length < subsampleSize) {
    const unused = all.filter((z) => !chosen.includes(z));
    chosen.push(...pickSome(unused, Math.min(subsampleSize - chosen.length, unused.length), rand));
  }
  return chosen.slice(0, Math.min(subsampleSize, all.length));
}

/**
 * How a merge attempt ended: `merged`, a merge was scored on the Pareto set; `skipped`, the picked merge was not worth
 * trying or was tried before, which ends the round; `declined`, no merge was picked or it scored lower on its
 * subsample, so the round goes on to reflect; `exhausted`, the evaluation budget ran out.
 */
type MergeOutcome = "merged" | "skipped" | "declined" | "exhausted";

/** Tries a merge of two candidates on the fronts, scoring it on a subsample first and on the Pareto set if it holds up. */
async function tryMerge(search: Search, fronts: ReadonlyArray<Set<number>>, scores: ReadonlyArray<number>): Promise<MergeOutcome> {
  const picked = pickMergePair(search.candidates, fronts, scores, search.rand);
  search.lastIterFoundNewProgram = false;
  if (!picked) {
    return "declined";
  }
  const merged = newMerge(search, picked, scores);
  return merged ? scoreMerge(search, picked, merged) : "skipped";
}

/**
 * The merge of a picked pair, recording the attempt; undefined when its ancestor scores above either parent or the
 * same pair, ancestor or composition was tried before.
 */
function newMerge(search: Search, { i, j, a }: { i: number; j: number; a: number }, scores: ReadonlyArray<number>): Config | undefined {
  if ((scores[a] ?? 0) > Math.min(scores[i] ?? 0, scores[j] ?? 0)) {
    return undefined;
  }
  const triKey = `${i}|${j}|${a}`;
  if (search.merges.attempted.has(triKey)) {
    return undefined;
  }
  search.merges.attempted.add(triKey);
  const merged = mergeConfigs(search.candidates, i, j, scores);
  const compositionKey = `${Math.min(i, j)}|${Math.max(i, j)}|${merged.signature}`;
  if (search.merges.compositions.has(compositionKey)) {
    return undefined;
  }
  search.merges.compositions.add(compositionKey);
  return merged.cfg;
}

/** The sum of `values` at `indices`. */
function sumOn(values: ReadonlyArray<number>, indices: ReadonlyArray<number>): number {
  return indices.reduce((sum, z) => sum + (values[z] ?? 0), 0);
}

/** Scores a merge on a subsample first and on the Pareto set if it holds up, adding it as a candidate. */
async function scoreMerge(search: Search, { i, j, a }: { i: number; j: number; a: number }, cfg: Config): Promise<MergeOutcome> {
  const scoresI = search.perInstanceScores[i] ?? [];
  const scoresJ = search.perInstanceScores[j] ?? [];
  const indices = pickMergeSubsample(scoresI, scoresJ, search.rand);
  const subsample = await search.budget.evaluate(cfg, indices.flatMap((z) => search.paretoSet[z] ?? []));
  if (!subsample) {
    return "exhausted";
  }
  if (subsample.sum < Math.max(sumOn(scoresI, indices), sumOn(scoresJ, indices))) {
    return "declined";
  }
  const full = await search.budget.evaluate(cfg, search.paretoSet);
  if (!full) {
    return "exhausted";
  }
  if (addCandidate(search, cfg, a, full)) {
    search.stagnation = 0;
  }
  search.merges.due -= 1;
  search.merges.tested += 1;
  return "merged";
}

/** Picks the file this round rewrites and proposes `parent` with that file rewritten from its evaluation. */
async function proposeChild(search: Search, round: number, parent: Candidate, parentEval: BatchEvaluation): Promise<{ target: Target; proposedCfg: Config }> {
  const target = search.picker.pick(round, search.rand);
  search.picker.recordProposal(target.id);
  const feedbackSummary = await summarizeFeedback(search.call, target.id, search.problem, parentEval.rows);
  const proposedCfg: Config = { ...parent.cfg, [target.id]: await proposeValue(search.call, target, parent.cfg[target.id] ?? target.current, feedbackSummary) };
  return { target, proposedCfg };
}

/**
 * Reflects on a parent picked from the fronts: rewrites one file, accepts the child if its sum beats the parent's on
 * every example, and then scores it on the Pareto set. Updates the stagnation count and schedules a merge after an
 * accepted child.
 */
async function tryReflect(search: Search, round: number, fronts: ReadonlyArray<Set<number>>, scores: ReadonlyArray<number>): Promise<"accepted" | "rejected" | "exhausted"> {
  const parentIdx = selectParent(fronts, scores, search.rand);
  search.lastIterFoundNewProgram = false;
  const parent = search.candidates[parentIdx] ?? search.candidates[0];
  const parentEval = parent && (await search.budget.evaluate(parent.cfg, search.examples));
  if (!parent || !parentEval) {
    return "exhausted";
  }
  const { target, proposedCfg } = await proposeChild(search, round, parent, parentEval);
  const childEval = await search.budget.evaluate(proposedCfg, search.examples);
  if (!childEval) {
    return "exhausted";
  }
  const accepted = childEval.sum > parentEval.sum;
  search.picker.recordResult(target.id, accepted, round);
  if (!accepted) {
    search.stagnation += 1;
    return "rejected";
  }
  const validation = await search.budget.evaluate(proposedCfg, search.paretoSet);
  if (!validation) {
    return "exhausted";
  }
  search.stagnation = addCandidate(search, proposedCfg, parentIdx, validation) ? 0 : search.stagnation + 1;
  search.lastIterFoundNewProgram = true;
  if (search.merges.tested < mergeMax) {
    search.merges.due += 1;
  }
  return "accepted";
}

/** What GEPA searches from and through: the starting files, the problem they address, and how texts are scored and validated. */
export type GepaSearch = {
  contexts: ReadonlyArray<Context>;
  problem: string;
  evaluate: EvaluateTexts;
  validate: (value: string) => string | undefined;
};

/** Runs GEPA over `search.contexts`, scoring every text through `evaluate`; the search's state is what `evaluate` remembers. */
export async function optimizeWithGepa(
  maxProposals: number,
  call: StructuredCaller,
  examples: ReadonlyArray<Example>,
  { contexts, problem, evaluate, validate }: GepaSearch,
): Promise<void> {
  const targets = contexts.map((context): Target => ({
    id: componentKey(context.path),
    current: context.content,
    description: `The whole of ${context.path}, repository guidance read by agents in this repository. Problem to address: ${problem}`,
    validate,
  }));
  const paretoSet = examples.slice(0, paretoSetSize);
  // Every distinct text is run once per example; the bound only has to cover GEPA's repeated, remembered evaluations.
  const budget = metricBudget(contexts, evaluate, examples.length * (1 + 5 * maxProposals));
  const baseCfg: Config = Object.fromEntries(targets.map((target) => [target.id, target.current]));
  const baseline = await budget.evaluate(baseCfg, paretoSet);
  if (!baseline) {
    throw new Error(`GEPA's evaluation budget of ${budget.maxMetricCalls} is too small to score the starting context`);
  }
  const candidates: Array<Candidate> = [{ cfg: { ...baseCfg }, parent: undefined, score: baseline.average }];
  const search: Search = {
    call, problem, rand: xorshift(), examples, paretoSet, picker: componentPicker(targets), budget,
    candidates, perInstanceScores: [baseline.scalars], archiveSize: paretoFront(candidates).length, stagnation: 0,
    lastIterFoundNewProgram: false, merges: { due: 0, tested: 0, attempted: new Set(), compositions: new Set() },
  };
  for (let round = 0; round < maxProposals && !budget.spent(); round++) {
    const fronts = instanceFronts(search.perInstanceScores);
    const scores = search.perInstanceScores.map(average);
    const merge = search.merges.due > 0 && search.lastIterFoundNewProgram ? await tryMerge(search, fronts, scores) : "declined";
    if (merge === "exhausted") {
      break;
    }
    if (merge !== "declined") {
      continue;
    }
    const reflection = await tryReflect(search, round, fronts, scores);
    if (reflection === "exhausted" || search.stagnation >= maxProposals) {
      break;
    }
  }
}

/**
 * Asks the critic for the general failure pattern behind the scored examples, the only feedback a proposal sees, so that
 * a proposal sees no task's details or judge's checks except through the critic.
 */
async function summarizeFeedback(call: StructuredCaller, targetId: string, problem: string, tuples: ReadonlyArray<Tuple>): Promise<string> {
  const critic = await call(
    rolePrompt(
      "Summarize the general failure pattern underlying the scored examples, as concise feedback on the guidance the target gives. Do not name task-specific files, commands or prompts, and do not repeat the wording of rubric checks.",
      [
        { name: "targetId", meaning: "Target program ID", value: targetId },
        { name: "problem", meaning: "The general failure pattern to address", value: problem },
        { name: "minibatch", meaning: "Array of {input, prediction, score}", value: tuples },
      ],
    ),
    CriticReply,
    criticSchema,
  );
  return critic.feedbackSummary.trim();
}

/**
 * Asks for a new value of the target from the critic's summary up to twice, the second time with why the first was
 * rejected. Returns the current value when no attempt gives a usable one.
 */
async function proposeValue(call: StructuredCaller, target: Target, currentValue: string, feedbackSummary: string): Promise<string> {
  let previousValidationError: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await call(
      rolePrompt("Propose an improved value for the component, guided by the feedback.", [
        { name: "componentKey", meaning: "Component key", value: target.id },
        { name: "componentKind", meaning: "Free-form component kind hint", value: "context-file" },
        { name: "componentDescription", meaning: "What this string is used for", value: target.description },
        { name: "constraints", meaning: "Hard constraints on the new value", value: constraints },
        { name: "currentValue", meaning: "Current value of the component", value: currentValue },
        { name: "feedbackSummary", meaning: "Summarized feedback", value: feedbackSummary === "" ? undefined : feedbackSummary },
        { name: "previousValidationError", meaning: "Why the previous proposal was rejected; avoid repeating it", value: previousValidationError },
      ]),
      ProposalReply,
      proposalSchema,
    );
    const candidate = reply.newValue.trim();
    if (candidate === "") {
      continue;
    }
    const problem = target.validate(candidate);
    if (problem === undefined) {
      return candidate;
    }
    previousValidationError = problem;
  }
  return currentValue;
}
