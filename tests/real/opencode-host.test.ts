/**
 * Opt-in checks that judge and optimizer calls run on the embedded OpenCode host with the credential it stores, against
 * a fake model endpoint so no paid model is called.
 */
import { afterAll, beforeAll, expect, test } from "vitest";
import { optimizeContext as optimizeWithAx } from "../../src/ax.ts";
import { judgeOutcome } from "../../src/judgment.ts";
import { ContextOptimization } from "../../src/models.ts";
import type { Model, OptimizationResult, Rubric } from "../../src/models.ts";
import { openModelCaller } from "../../src/opencode/host.ts";
import { optimizeContext } from "../../src/optimize/index.ts";
import type { SearchDeps } from "../../src/optimize/index.ts";
import { startFakeUpstream } from "./fake-upstream.ts";
import type { Turn } from "./fake-upstream.ts";
import { fakeAzureEffects, fakeRealKey } from "./host.ts";

const model: Model = { providerID: "azure", id: "gpt-6.2-sol", variant: "high" };
let upstream: Awaited<ReturnType<typeof startFakeUpstream>>;
let host: Awaited<ReturnType<typeof openModelCaller>>;
beforeAll(async () => {
  upstream = await startFakeUpstream(model.id);
  host = await openModelCaller(model, fakeAzureEffects(upstream.url.href, [model.id]));
});
afterAll(async () => {
  await host?.[Symbol.asyncDispose]();
  await upstream?.[Symbol.asyncDispose]();
});

const rubric: Rubric = { task: "Grade the note.", materials: "None.", example: "A note.", checks: [{ id: "clear", question: "Is the note clear?", required: true }] };

test("a judge call reaches the model with the stored key and no tools, and a fenced verdict is scored", async () => {
  const verdict = JSON.stringify({ checks: { clear: { passed: true, reason: "It is clear." } } });
  upstream.setScript([{ text: "```json\n" + verdict + "\n```" }]);
  const before = upstream.requests.length;
  const judgment = await judgeOutcome(host.call, rubric, "blind", { files: { "note.md": "A clear note." } }, {
    timeoutMs: 60_000, signal: new AbortController().signal,
  });
  expect(judgment).toMatchObject({ kind: "scored", checks: { clear: { passed: true } }, report: { model: { providerID: "azure", id: "gpt-6.2-sol", variant: "high" } } });
  const requests = upstream.requests.slice(before).filter((request) => request.body.model === model.id && JSON.stringify(request.body.input).includes("A clear note."));
  expect(requests).toHaveLength(1);
  expect(requests.every((request) => request.headers["api-key"] === fakeRealKey && !request.headers.authorization)).toBe(true);
  expect(requests[0]?.body.tools ?? []).toEqual([]);
});

test("aborting a call that the model holds open rejects, and the host takes the next call", async () => {
  upstream.setScript([{ hold: true }, { text: "next" }]);
  const stop = new AbortController();
  const calling = host.call("Wait.", stop.signal);
  setTimeout(() => stop.abort(new Error("stopped")), 500);
  await expect(calling).rejects.toThrow("stopped");
  await expect(host.call("Answer.")).resolves.toMatchObject({ response: "next" });
});

const strip = <T extends { description: string }>(change: T) => ({ ...change, description: "" });

/**
 * Runs one search round with `optimize` through the host, the model answering with `turns`. Proposals score 0.5 and the
 * starting context 0; returns the result without the change description, which names the implementation.
 */
async function searchRound(optimize: typeof optimizeContext, optimization: ContextOptimization, turns: Array<Turn>) {
  upstream.setScript(turns);
  const before = upstream.requests.length;
  const deps: SearchDeps = {
    model: host.call,
    admit: () => true,
    spend: () => {},
    taskPaths: [],
    evaluate: async (proposal, examples) => ({
      kind: "scored",
      costUSD: 0,
      feedback: examples.map(({ task, slot }) => ({ trialId: `${task}-${slot}`, passed: false, score: proposal ? 0.5 : 0, response: "A review.", reasons: ["It missed the point."] })),
    }),
  };
  const result: OptimizationResult = await optimize(optimization, { tasks: [{ id: "review", prompt: "Review this change." }] }, [{ path: "REVIEW.md", content: "- Coding\n" }], deps);
  const requests = upstream.requests.slice(before).filter((request) => request.body.model === model.id && !JSON.stringify(request.body.input).includes("You name conversations"));
  expect(requests.every((request) => request.headers["api-key"] === fakeRealKey && (request.body.tools ?? []).length === 0)).toBe(true);
  return {
    requests: requests.length,
    result: { ...result, selectedChange: result.selectedChange && strip(result.selectedChange), proposals: result.proposals.map((entry) => ({ ...entry, proposal: { ...entry.proposal, contextChange: strip(entry.proposal.contextChange) } })) },
  };
}

const json = (value: object): Turn => ({ text: JSON.stringify(value) });
const settings = { editablePaths: ["REVIEW.md"], maxProposals: 1, trialsPerProposal: 2 };

test("a GEPA round on the host proposes the same edit as Ax's GEPA from the same replies", async () => {
  const turns = [json({ feedbackSummary: "Reviews miss the point." }), { text: "```json\n" + JSON.stringify({ newValue: "- Coding\n- Name what to cut.\n" }) + "\n```" }];
  const native = await searchRound(optimizeContext, ContextOptimization.parse(settings), turns);
  expect(native.requests).toBe(2);
  expect(native.result.selectedChange?.edits).toEqual([{ kind: "modify", path: "REVIEW.md", find: "- Coding\n", replace: "- Coding\n- Name what to cut." }]);
  expect(await searchRound(optimizeWithAx, ContextOptimization.parse(settings), turns)).toEqual(native);
});

test("an ACE round on the host curates the same playbook as Ax's ACE from the same replies", async () => {
  const optimization = ContextOptimization.parse({ ...settings, optimizer: "ace", ace: { maxEpochs: 1, maxReflectorRounds: 1 } });
  const reflection = { reasoning: "r", errorIdentification: "The review misses a point.", rootCauseAnalysis: "r", correctApproach: "r", keyInsight: "r", bulletTags: [] };
  const turns = [json(reflection), json({ reasoning: "r", operations: [{ type: "ADD", section: "Guidelines", content: "Name the reader." }] })];
  const native = await searchRound(optimizeContext, optimization, turns);
  expect(native.requests).toBe(2);
  expect(native.result.selectedChange?.edits).toEqual([{ kind: "modify", path: "REVIEW.md", find: "- Coding\n", replace: "- Coding\n\n## Learned guidance\n\n### Guidelines\n\n- Name the reader.\n" }]);
  expect(await searchRound(optimizeWithAx, optimization, turns)).toEqual(native);
});
