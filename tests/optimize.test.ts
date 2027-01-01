import { describe, expect, test } from "vitest";
import { applyEdits } from "../src/benchmark/fixture.ts";
import { optimizeContext } from "../src/optimize/index.ts";
import type { SearchDeps } from "../src/optimize/index.ts";
import type { ModelCaller } from "../src/harness/model-calls.ts";
import { ContextChange } from "../src/models.ts";
import type { ContextOptimization, ContextScore, Proposal } from "../src/models.ts";

const search = { problem: "Reviews bury the point.", tasks: ["review"] };
const optimization: ContextOptimization = {
  editablePaths: ["REVIEW.md"],
  maxProposals: 2,
  trialsPerProposal: 2,
};
const contexts = [{ path: "REVIEW.md", content: "- Coding\n" }];

/**
 * A fake optimizer model answering with the JSON object each role asks for: feedback summaries, and proposals from `proposals`
 * in order. Each call costs $0.003. `fails` gives the error a call by number throws, if any.
 */
function fakeModel(proposals: Array<string>, fails?: (call: number) => string | undefined) {
  return fakeResponses(
    (prompt) => replyFields(prompt).includes("newValue") ? { newValue: proposals.shift() ?? "- Coding\n" } : { feedbackSummary: "Reviews miss the point." },
    fails,
  );
}

/** The fields of the JSON object a prompt asks for, which name the optimizer role asking. */
function replyFields(prompt: string): Array<string> {
  const marker = "matching this JSON schema:\n\n";
  const schema: unknown = JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length));
  return typeof schema === "object" && schema !== null && "properties" in schema && typeof schema.properties === "object" && schema.properties !== null ? Object.keys(schema.properties) : [];
}

/** A fake optimizer model answering each prompt with `reply`'s JSON, or with `reply`'s text when it is a string. */
function fakeResponses(reply: (prompt: string) => object | string, fails: (call: number) => string | undefined = () => undefined) {
  const calls: Array<string> = [];
  const call: ModelCaller = async (prompt) => {
    calls.push(prompt);
    const error = fails(calls.length);
    if (error !== undefined) {
      throw new Error(error);
    }
    const answer = reply(prompt);
    const response = typeof answer === "string" ? answer : JSON.stringify(answer);
    return { response, model: { providerID: "azure", id: "gpt-6.2-sol", variant: "high" }, costUSD: 0.003, tokens: { input: 1000, output: 100, reasoning: 0 } };
  };
  return { calls, call };
}

/**
 * Search deps whose trials pass the fraction of required checks `score` gives, `true` for all and `false` for none,
 * recording every evaluation and every billed cost. A trial passes only when it passes all of them.
 */
function fakeDeps(model: ReturnType<typeof fakeModel>, score: (proposal: Proposal | null, slot: number) => number | boolean, overrides: Partial<SearchDeps> = {}) {
  const seen = { evaluated: [] as Array<{ id: string; slots: Array<number>; tasks: Array<string> }>, spent: [] as Array<number> };
  const deps: SearchDeps = {
    model: model.call,
    admit: () => true,
    spend: (costUSD) => seen.spent.push(costUSD),
    taskPaths: ["bin/tool"],
    evaluate: async (proposal, examples): Promise<ContextScore> => {
      seen.evaluated.push({ id: proposal?.id ?? "starting", slots: examples.map(({ slot }) => slot), tasks: examples.map(({ task }) => task) });
      const feedback = examples.map(({ task, slot }) => {
        const trialScore = Number(score(proposal, slot));
        return { trialId: `${task}-${slot}`, passed: trialScore === 1, score: trialScore, response: "A review.", reasons: trialScore === 1 ? [] : ["It missed the point."] };
      });
      return { kind: "scored", feedback, costUSD: 0.5 };
    },
    ...overrides,
  };
  return { deps, seen };
}

const textOf = (proposal: Proposal | null) => (proposal?.contextChange.edits[0]?.kind === "modify" ? proposal.contextChange.edits[0].replace : "");

describe("optimizeContext", () => {
  test("runs each distinct text once per slot and selects the best generated edit that beats the starting text, first on ties", async () => {
    const model = fakeModel(["- Coding\n- Name what to cut.\n", "- Coding\n- Ask who reads it.\n"]);
    const { deps, seen } = fakeDeps(model, (proposal, slot) => proposal !== null && slot === 0);
    const result = await optimizeContext(optimization, search, contexts, deps);

    expect(seen.evaluated.map(({ id, slots }) => ({ id, slots }))).toEqual([
      { id: "starting", slots: [0, 1] },
      { id: "p1", slots: [0, 1] },
      { id: "p2", slots: [0, 1] },
    ]);
    expect(result.starting.score).toBe(0);
    expect(result.proposals.map(({ proposal, score }) => [proposal.id, textOf(proposal), score])).toEqual([
      // GEPA trims the text it generates.
      ["p1", "- Coding\n- Name what to cut.", 0.5],
      ["p2", "- Coding\n- Ask who reads it.", 0.5],
    ]);
    expect(result.selectedChange).toEqual(result.proposals[0]?.proposal.contextChange);
    expect(result.cost).toEqual({ searchUSD: 1.5, optimizerUSD: model.calls.length * 0.003, trials: 6, optimizerCalls: model.calls.length });
    expect(seen.spent.every((cost) => cost === 0.003)).toBe(true);
  });

  test("updates an empty editable file while preserving its executable bit", async () => {
    const model = fakeModel(["- Name what to cut.\n"]);
    const { deps } = fakeDeps(model, (proposal, slot) => proposal !== null && slot === 0);
    const result = await optimizeContext({ ...optimization, maxProposals: 1 }, search, [{ path: "REVIEW.md", content: "" }], deps);

    const change = ContextChange.parse(result.selectedChange);
    const changed = applyEdits(new Map([["REVIEW.md", { content: Buffer.from(""), executable: true }]]), change.edits);
    expect(changed.get("REVIEW.md")?.content.toString()).toBe("- Name what to cut.");
    expect(changed.get("REVIEW.md")?.executable).toBe(true);
  });

  test("selects nothing when no proposal scores strictly higher than the starting text", async () => {
    const model = fakeModel(["- Coding\n- Name what to cut.\n", "- Coding\n- Ask who reads it.\n"]);
    const { deps } = fakeDeps(model, (_proposal, slot) => slot === 0);
    const result = await optimizeContext(optimization, search, contexts, deps);

    expect(result.starting.score).toBe(0.5);
    expect(result.proposals.map(({ score }) => score)).toEqual([0.5, 0.5]);
    expect(result.selectedChange).toBeNull();
  });

  test("shows GEPA the fraction of required checks each trial passed and selects the proposal that passes the most, though no trial passes them all", async () => {
    const model = fakeModel(["- Coding\n- Name what to cut.\n", "- Coding\n- Ask who reads it.\n"]);
    // Required checks passed out of three, by slot.
    const { deps, seen } = fakeDeps(model, (proposal, slot) => ((textOf(proposal).includes("cut") ? [1, 2] : textOf(proposal).includes("reads") ? [2, 2] : [0, 1])[slot] ?? 0) / 3);
    const result = await optimizeContext(optimization, search, contexts, deps);

    expect(seen.evaluated.map(({ id }) => id)).toEqual(["starting", "p1", "p2"]);
    expect(result.starting.score).toBe(1 / 6);
    expect(result.proposals.map(({ proposal, score }) => [proposal.id, score])).toEqual([["p1", 0.5], ["p2", 2 / 3]]);
    expect([...result.starting.feedback, ...result.proposals.flatMap(({ feedback }) => feedback)].some((trial) => trial.passed)).toBe(false);
    expect(result.selectedChange).toEqual(result.proposals[1]?.proposal.contextChange);
  });

  test("describes GEPA's file by the problem", async () => {
    const model = fakeModel(["- Coding\n- Name what to cut.\n"]);
    const { deps } = fakeDeps(model, () => false);
    await optimizeContext({ ...optimization, maxProposals: 1 }, search, contexts, deps);

    expect(model.calls[1]).toContain(`Problem to address: ${search.problem}`);
  });

  test("shows the critic the problem and the scored examples, and the proposer only the critic's summary of them", async () => {
    const model = fakeModel(["- Coding\n- Name what to cut.\n"]);
    const { deps } = fakeDeps(model, (_proposal, slot) => slot / 3);
    await optimizeContext({ ...optimization, maxProposals: 1 }, search, contexts, deps);

    const [critic, proposer] = model.calls;
    expect(critic).toContain(search.problem);
    expect(critic).toContain("## `minibatch`");
    expect(critic).toContain(`"score": ${1 / 3}`);
    expect(critic).toContain("It missed the point.");
    expect(proposer).toContain("Reviews miss the point.");
    expect(proposer).not.toContain("## `minibatch`");
    expect(proposer).not.toContain("It missed the point.");
  });

  test.each([
    { name: "keeps the first of tied proposals", starting: [0, 0, 0], selected: 0 },
    { name: "selects nothing when proposals tie with the starting text", starting: [3, 2, 1], selected: undefined },
  ])("$name, though their fractional means differ after summation", async ({ starting, selected }) => {
    const model = fakeModel(["- Coding\n- Name what to cut.\n", "- Coding\n- Ask who reads it.\n"]);
    // Required checks passed out of ten, by slot: every context averages 0.2 except a starting text of zeros.
    const { deps } = fakeDeps(model, (proposal, slot) => ((textOf(proposal).includes("cut") ? [3, 2, 1] : textOf(proposal).includes("reads") ? [1, 2, 3] : starting)[slot] ?? 0) / 10);
    const result = await optimizeContext({ ...optimization, trialsPerProposal: 3 }, search, contexts, deps);

    expect(result.proposals.map(({ proposal }) => proposal.id)).toEqual(["p1", "p2"]);
    expect(result.selectedChange).toEqual(selected === undefined ? null : result.proposals[selected]?.proposal.contextChange);
  });

  test("does not stop at a proposal that passes some required checks of every trial, only once every trial passes them all", async () => {
    const model = fakeModel(["- Coding\n- Name what to cut.\n", "- Coding\n- Ask who reads it.\n", "- Coding\n- Unneeded.\n"]);
    // Required checks passed out of three, by slot.
    const { deps, seen } = fakeDeps(model, (proposal, slot) => ((textOf(proposal).includes("cut") ? [3, 2] : textOf(proposal).includes("reads") ? [3, 3] : [2, 2])[slot] ?? 0) / 3);
    const result = await optimizeContext({ ...optimization, maxProposals: 4 }, search, contexts, deps);

    expect(seen.evaluated.map(({ id }) => id)).toEqual(["starting", "p1", "p2"]);
    expect(result.proposals.map(({ proposal }) => proposal.id)).toEqual(["p1", "p2"]);
    expect(result.proposals[0]?.score).toBeCloseTo(5 / 6);
    expect(result.proposals[1]?.score).toBe(1);
    expect(result.selectedChange).toEqual(result.proposals[1]?.proposal.contextChange);
  });

  test("stops at the first proposal that passes every search trial: no trial or optimizer model call starts after it", async () => {
    const model = fakeModel(["- Coding\n- Name what to cut.\n", "- Coding\n- Ask who reads it.\n"]);
    const { deps, seen } = fakeDeps(model, (proposal) => proposal !== null);
    const result = await optimizeContext({ ...optimization, maxProposals: 4 }, search, contexts, deps);

    expect(seen.evaluated.map(({ id }) => id)).toEqual(["starting", "p1"]);
    // The feedback summary and the proposal that produced p1.
    expect(model.calls.length).toBe(2);
    expect(result.cost.optimizerCalls).toBe(2);
    expect(result.selectedChange).toEqual(result.proposals[0]?.proposal.contextChange);
  });

  test("proposes nothing when the starting text passes every search trial", async () => {
    const model = fakeModel(["- Coding\n- Name what to cut.\n"]);
    const { deps, seen } = fakeDeps(model, () => true);
    const result = await optimizeContext(optimization, search, contexts, deps);

    expect(seen.evaluated.map(({ id }) => id)).toEqual(["starting"]);
    expect(model.calls.length).toBe(0);
    expect(result).toMatchObject({ starting: { score: 1 }, proposals: [], selectedChange: null });
  });

  test("searches several tasks at once: each task's trial slot is one example, run once per distinct text", async () => {
    const model = fakeModel(["- Coding\n- Name what to cut.\n"]);
    const { deps, seen } = fakeDeps(model, (proposal) => proposal !== null);
    const tasks = ["a", "b", "c"];
    const result = await optimizeContext({ ...optimization, maxProposals: 1, trialsPerProposal: 1 }, { problem: search.problem, tasks }, contexts, deps);

    expect(seen.evaluated.map(({ id, tasks: evaluated, slots }) => ({ id, tasks: evaluated, slots }))).toEqual([
      { id: "starting", tasks: ["a", "b", "c"], slots: [0, 0, 0] },
      { id: "p1", tasks: ["a", "b", "c"], slots: [0, 0, 0] },
    ]);
    expect(result.proposals.map(({ score }) => score)).toEqual([1]);
    expect(result.starting.feedback.map(({ trialId }) => trialId)).toEqual(["a-0", "b-0", "c-0"]);
  });

  test("refuses a proposal that names a file of the task's change and selects nothing when no valid edit is left", async () => {
    const model = fakeModel(Array.from({ length: 4 }, () => "- Coding\n- Check bin/tool/README.md.\n"));
    const { deps, seen } = fakeDeps(model, () => false);
    const result = await optimizeContext(optimization, search, contexts, deps);

    expect(seen.evaluated.map(({ id }) => id)).toEqual(["starting"]);
    expect(result.rejected.length).toBeGreaterThan(0);
    expect(result).toMatchObject({ proposals: [], selectedChange: null });
  });

  test("asks the optimizer model for a JSON object under a schema, so a multi-line proposal keeps its line breaks, fenced or not", async () => {
    const proposal = "- Coding\n- Name what to cut.\n";
    const model = fakeResponses((prompt) => replyFields(prompt).includes("newValue") ? "```json\n" + JSON.stringify({ newValue: proposal }) + "\n```" : { feedbackSummary: "Reviews miss the point." });
    const { deps } = fakeDeps(model, () => false);
    const result = await optimizeContext({ ...optimization, maxProposals: 1 }, search, contexts, deps);

    expect(model.calls.length).toBe(2);
    expect(model.calls.every((prompt) => /# Answer format[\s\S]*"type":"object"/.test(prompt))).toBe(true);
    expect(result.proposals.map(({ proposal }) => textOf(proposal))).toEqual(["- Coding\n- Name what to cut."]);
  });

  test("stops at an incomplete search score: no trial or model call starts after it, and the search fails", async () => {
    const model = fakeModel(["- Coding\n- Name what to cut.\n", "- Coding\n- Ask who reads it.\n"]);
    const { deps, seen } = fakeDeps(model, () => false, {
      evaluate: async (proposal, examples) => {
        seen.evaluated.push({ id: proposal?.id ?? "starting", slots: examples.map(({ slot }) => slot), tasks: [] });
        return proposal ? { kind: "incomplete", errors: ["t1: the judge failed"], costUSD: 0.5 } : { kind: "scored", costUSD: 0.5, feedback: examples.map(({ slot }) => ({ trialId: `t${slot}`, passed: false, score: 0, response: "r", reasons: [] })) };
      },
    });
    await expect(optimizeContext(optimization, search, contexts, deps)).rejects.toThrow(/incomplete: t1: the judge failed/);
    // The feedback summary and the proposal that produced p1; nothing after p1's incomplete score.
    expect(seen.evaluated.map(({ id }) => id)).toEqual(["starting", "p1"]);
    expect(model.calls.length).toBe(2);
  });

  test("fails when evaluating a proposal rejects or an optimizer call throws, without starting more work", async () => {
    const model = fakeModel(["- Coding\n- Name what to cut.\n", "- Coding\n- Ask who reads it.\n"]);
    const rejecting = fakeDeps(model, () => false, {
      evaluate: async (proposal, examples) => {
        rejecting.seen.evaluated.push({ id: proposal?.id ?? "starting", slots: examples.map(({ slot }) => slot), tasks: [] });
        if (proposal) {
          throw new Error("could not write judgments.json");
        }
        return { kind: "scored", costUSD: 0.5, feedback: examples.map(({ slot }) => ({ trialId: `t${slot}`, passed: false, score: 0, response: "r", reasons: [] })) };
      },
    });
    await expect(optimizeContext(optimization, search, contexts, rejecting.deps)).rejects.toThrow(/could not write judgments.json/);
    expect(rejecting.seen.evaluated.map(({ id }) => id)).toEqual(["starting", "p1"]);
    expect(model.calls.length).toBe(2);

    let calls = 0;
    const throwing = fakeDeps(fakeModel([]), () => false, {
      model: async () => {
        calls += 1;
        throw new Error("connection reset");
      },
    });
    await expect(optimizeContext(optimization, search, contexts, throwing.deps)).rejects.toThrow(/connection reset/);
    expect(calls).toBe(1);
    expect(throwing.seen.evaluated.map(({ id }) => id)).toEqual(["starting"]);
  });

  test("fails on a failed optimizer model call and on a spent budget, without starting more work", async () => {
    const failing = fakeModel(["- Coding\n- Name what to cut.\n"], (call) => (call === 1 ? "the provider is down" : undefined));
    const failed = fakeDeps(failing, () => false);
    await expect(optimizeContext(optimization, search, contexts, failed.deps)).rejects.toThrow(/the provider is down/);
    expect(failing.calls.length).toBe(1);
    expect(failed.seen.evaluated.map(({ id }) => id)).toEqual(["starting"]);

    let spent = 0;
    const budgeted = fakeModel(["- Coding\n- Name what to cut.\n"]);
    const overBudget = fakeDeps(budgeted, () => false, { admit: () => spent < 0.005, spend: (costUSD) => void (spent += costUSD) });
    await expect(optimizeContext(optimization, search, contexts, overBudget.deps)).rejects.toThrow(/budget was spent/);
    // Two calls are admitted under the threshold; the third would start past it.
    expect(budgeted.calls.length).toBe(2);
    expect(overBudget.seen.evaluated.map(({ id }) => id)).toEqual(["starting"]);
  });

  test("stops after one blank optimizer reply and bills it", async () => {
    const model = fakeResponses(() => " ");
    const { deps, seen } = fakeDeps(model, () => false);
    await expect(optimizeContext(optimization, search, contexts, deps)).rejects.toThrow(/no answer text/);

    expect(model.calls).toHaveLength(1);
    expect(seen.evaluated.map(({ id }) => id)).toEqual(["starting"]);
    expect(seen.spent).toEqual([0.003]);
  });

  test("stops on an optimizer reply that does not match its schema without retrying it", async () => {
    const model = fakeResponses(() => ({}));
    const { deps, seen } = fakeDeps(model, () => false);
    await expect(optimizeContext(optimization, search, contexts, deps)).rejects.toThrow(/optimizer model call failed/);

    expect(model.calls).toHaveLength(1);
    expect(seen.evaluated.map(({ id }) => id)).toEqual(["starting"]);
  });
});
