import { describe, expect, test } from "vitest";
import { optimizeContext as optimizeWithAx } from "../src/ax.ts";
import { ContextOptimization } from "../src/models.ts";
import type { Context, ContextScore, OptimizationResult, Proposal } from "../src/models.ts";
import type { ModelCaller } from "../src/opencode/host.ts";
import { optimizeContext } from "../src/optimize/index.ts";
import type { SearchDeps } from "../src/optimize/index.ts";

type Search = { tasks: Array<{ id: string; prompt: string }> };
type Scenario = {
  optimization: ContextOptimization;
  search: Search;
  contexts: Array<Context>;
  /** Makes, for each run, the replies to optimizer prompts, given the fields of the JSON object asked for and the prompt. */
  replies: () => (fields: Array<string>, prompt: string) => object;
  /** The fraction of required checks a trial of `texts`, one per context, passes on `slot` of `task`. */
  score: (texts: Record<string, string>, task: string, slot: number) => number;
  /** Whether a model call may start, given the cost billed so far. */
  admit?: (spent: number) => boolean;
};

function replyFields(prompt: string): Array<string> {
  const marker = "matching this JSON schema:\n\n";
  const schema: unknown = JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length));
  return typeof schema === "object" && schema !== null && "properties" in schema && typeof schema.properties === "object" && schema.properties !== null ? Object.keys(schema.properties) : [];
}

/** Runs one optimizer on a scenario, recording what it evaluated and billed. */
async function run(optimize: typeof optimizeContext, scenario: Scenario) {
  const reply = scenario.replies();
  const seen = { evaluated: [] as Array<{ texts: Record<string, string>; examples: Array<string> }>, spent: [] as Array<number> };
  const model: ModelCaller = async (prompt) => {
    const response = JSON.stringify(reply(replyFields(prompt), prompt));
    return { response, model: { providerID: "azure", id: "gpt-6.2-sol", variant: "high" }, costUSD: 0.003, tokens: { input: 1000, output: 100, reasoning: 0 } };
  };
  const textsOf = (proposal: Proposal | null) =>
    Object.fromEntries(scenario.contexts.map(({ path, content }) => {
      const edit = proposal?.contextChange.edits.find((candidate) => candidate.path === path);
      return [path, edit?.kind === "modify" ? edit.replace : content];
    }));
  const deps: SearchDeps = {
    model,
    admit: () => (scenario.admit ?? (() => true))(seen.spent.reduce((sum, cost) => sum + cost, 0)),
    spend: (costUSD) => seen.spent.push(costUSD),
    taskPaths: ["bin/tool"],
    evaluate: async (proposal, examples): Promise<ContextScore> => {
      const texts = textsOf(proposal);
      seen.evaluated.push({ texts, examples: examples.map(({ task, slot }) => `${task}-${slot}`) });
      const feedback = examples.map(({ task, slot }) => {
        const score = scenario.score(texts, task, slot);
        return { trialId: `${task}-${slot}`, passed: score === 1, score, response: `A review scoring ${score}.`, reasons: score === 1 ? [] : ["It missed the point."] };
      });
      return { kind: "scored", feedback, costUSD: 0.5 };
    },
  };
  const outcome = await optimize(scenario.optimization, scenario.search, scenario.contexts, deps).then(
    (result): { result: OptimizationResult } => ({ result }),
    (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
  );
  return { outcome: describeless(outcome), seen };
}

const strip = <T extends { description: string }>(change: T) => ({ ...change, description: "" });

/** The outcome without the change description, which names the implementation. */
function describeless(outcome: { result: OptimizationResult } | { error: string }) {
  if ("error" in outcome) {
    return outcome;
  }
  const { result } = outcome;
  return {
    result: {
      ...result,
      proposals: result.proposals.map((entry) => ({ ...entry, proposal: { ...entry.proposal, contextChange: strip(entry.proposal.contextChange) } })),
      selectedChange: result.selectedChange && strip(result.selectedChange),
    },
  };
}

async function expectParity(scenario: Scenario) {
  const ax = await run(optimizeWithAx, scenario);
  const native = await run(optimizeContext, scenario);
  expect(native.outcome).toEqual(ax.outcome);
  expect(native.seen).toEqual(ax.seen);
  return native;
}

const review = { tasks: [{ id: "review", prompt: "Review this change." }] };
const gepa = (settings: Partial<ContextOptimization>) => ContextOptimization.parse({ editablePaths: ["REVIEW.md"], maxProposals: 3, trialsPerProposal: 2, ...settings });
const lines = (text: string) => text.split("\n").filter((line) => line.startsWith("- ")).length;

/** GEPA replies: a fixed critic summary, and per file, the next proposal from its list. */
function gepaReplies(proposals: Record<string, Array<string>>) {
  const queues = new Map(Object.entries(proposals).map(([path, list]) => [path, [...list]]));
  return (fields: Array<string>, prompt: string) => {
    if (!fields.includes("newValue")) {
      return { feedbackSummary: "Reviews miss the point." };
    }
    const path = /context:([\w.-]+\.md)/.exec(prompt)?.[1] ?? "";
    return { newValue: queues.get(path)?.shift() ?? "- Coding\n" };
  };
}

describe("native GEPA matches Ax GEPA", () => {
  test("on proposals that score higher, lower and equal to their parents", async () => {
    const native = await expectParity({
      optimization: gepa({ maxProposals: 4 }),
      search: review,
      contexts: [{ path: "REVIEW.md", content: "- Coding\n" }],
      replies: () => gepaReplies({ "REVIEW.md": ["- Coding\n- Name what to cut.\n", "- Coding\n", "- Coding\n- Name what to cut.\n- Ask who reads it.\n", "- Unrelated.\n"] }),
      score: (texts, _task, slot) => Math.min(0.9, (lines(texts["REVIEW.md"] ?? "") - 1) * 0.3 + slot * 0.05),
    });
    expect("result" in native.outcome && native.outcome.result.proposals.length).toBeGreaterThan(1);
  });

  test("on rejected texts, ties within 1e-9 and partial passes", async () => {
    await expectParity({
      optimization: gepa({ trialsPerProposal: 3 }),
      search: review,
      contexts: [{ path: "REVIEW.md", content: "- Coding\n" }],
      replies: () => gepaReplies({ "REVIEW.md": ["- Check bin/tool/README.md.\n", "- Coding\n- Name what to cut.\n", "- Coding\n- Ask who reads it.\n"] }),
      score: (texts, _task, slot) => ((texts["REVIEW.md"]?.includes("cut") ? [3, 2, 1] : texts["REVIEW.md"]?.includes("reads") ? [1, 2, 3] : [0, 0, 1])[slot] ?? 0) / 10,
    });
  });

  test("on a halt at a perfect score and on a spent budget", async () => {
    const scenario = {
      optimization: gepa({ maxProposals: 4 }),
      search: review,
      contexts: [{ path: "REVIEW.md", content: "- Coding\n" }],
      replies: () => gepaReplies({ "REVIEW.md": ["- Coding\n- Name what to cut.\n", "- Coding\n- Ask who reads it.\n"] }),
    };
    await expectParity({ ...scenario, score: (texts) => (texts["REVIEW.md"]?.includes("reads") ? 1 : texts["REVIEW.md"]?.includes("cut") ? 0.5 : 0) });
    const native = await expectParity({ ...scenario, score: (texts) => (texts["REVIEW.md"]?.includes("cut") ? 0.5 : 0), admit: (spent) => spent < 0.008 });
    expect(native.outcome).toMatchObject({ error: expect.stringMatching(/budget was spent/) });
  });

  test("on several files, picked by the bandit, and merges of candidates that changed different files", async () => {
    const files = ["A.md", "B.md", "C.md"];
    const native = await expectParity({
      optimization: gepa({ editablePaths: files, maxProposals: 8, trialsPerProposal: 3 }),
      search: { tasks: [{ id: "a", prompt: "Review a." }, { id: "b", prompt: "Review b." }] },
      contexts: files.map((path) => ({ path, content: "- Coding\n" })),
      replies: () => gepaReplies(Object.fromEntries(files.map((path) => [path, [1, 2, 3, 4].map((round) => `- Coding\n- ${path} rule ${round}.\n`)]))),
      // Each file's rewrite helps its own examples and hurts the others a little, so a candidate stays on the fronts of
      // the examples its parent leads on, and siblings that rewrote different files lead on different examples.
      score: (texts, task, slot) =>
        files.reduce((sum, path, index) => {
          if (texts[path] === "- Coding\n") {
            return sum;
          }
          return sum + ((task === "a" ? slot : slot + 3) % files.length === index ? 0.4 : -0.1);
        }, 0.3),
    });
    // GEPA first scores a merge on a subsample of 5 of the 6 examples; every other evaluation covers all of them.
    expect(native.seen.evaluated.some(({ examples }) => examples.length === 5)).toBe(true);
  });
});

const add = (content: string) => ({ type: "ADD", section: "Guidelines", content });

/** ACE replies: a reflection, then the Curator's next operations from `deltas`. */
function aceReplies(deltas: Array<Array<object>>) {
  const queue = [...deltas];
  return (fields: Array<string>) =>
    fields.includes("operations")
      ? { reasoning: "Keep feedback actionable.", operations: queue.shift() ?? [] }
      : {
        reasoning: "Compare the review with external feedback.",
        errorIdentification: "The review misses a useful point.",
        rootCauseAnalysis: "The guidance is too broad.",
        correctApproach: "Make reviews actionable.",
        keyInsight: "Point out concrete improvements.",
        bulletTags: [],
      };
}

describe("native ACE matches Ax ACE", () => {
  test("across two epochs with dedupe, pruning, removals, no-op additions and rejected texts", async () => {
    const native = await expectParity({
      optimization: ContextOptimization.parse({
        editablePaths: ["REVIEW.md"],
        maxProposals: 5,
        trialsPerProposal: 2,
        optimizer: "ace",
        ace: { maxEpochs: 2, maxReflectorRounds: 2, maxSectionSize: 2 },
      }),
      search: review,
      contexts: [{ path: "REVIEW.md", content: "- Coding\n" }],
      replies: () => aceReplies([
        [add("Name the reader."), add("name the reader. ")],
        [add("Check bin/tool/README.md.")],
        [add("Ask who reads it."), add("Point out what to cut.")],
        [{ type: "REMOVE", section: "Guidelines" }, { type: "UPDATE", section: "Guidelines", content: "Say what to cut first." }, add("No update needed.")],
      ]),
      score: (texts, _task, slot) => Math.min(0.9, (lines(texts["REVIEW.md"] ?? "") - 1) * 0.2 + slot * 0.1),
    });
    expect("result" in native.outcome && native.outcome.result.rejected.length).toBe(1);
  });

  test("on a halt at a perfect score", async () => {
    await expectParity({
      optimization: ContextOptimization.parse({ editablePaths: ["REVIEW.md"], maxProposals: 4, trialsPerProposal: 2, optimizer: "ace", ace: { maxEpochs: 2 } }),
      search: review,
      contexts: [{ path: "REVIEW.md", content: "- Coding\n" }],
      replies: () => aceReplies([[{ type: "ADD", section: "Guidelines", content: "Name the reader." }], [{ type: "ADD", section: "Guidelines", content: "Ask who reads it." }]]),
      score: (texts) => (lines(texts["REVIEW.md"] ?? "") >= 3 ? 1 : 0.5),
    });
  });
});
