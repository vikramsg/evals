import { describe, expect, test } from "vitest";
import { z } from "zod";
import { caseOf, judgeCase, judgeCaseUnderBudget, judgmentCostUSD, requiredCheckScore } from "../../src/judge/judgment.ts";
import type { Case, Judgment, ModelReport, Outcome, Rubric, SessionReport } from "../../src/models.ts";
import type { ModelCaller } from "../../src/harness/model-calls.ts";
import { trackBudget } from "../../src/orchestration.ts";
import type { Budget } from "../../src/orchestration.ts";

const rubric: Rubric = {
  task: "Grade the README.",
  materials: "The change.",
  checks: [
    { id: "good", question: "Is it good?", required: true },
    { id: "short", question: "Is it short?", required: false },
  ],
  example: "A good README.",
};

const valid = JSON.stringify({ checks: { good: { passed: true, reason: "r" }, short: { passed: true, reason: "r" } } });
const malformed = '{"checks": {"good": {"passed": true "reason": "r"}}}';

/** A scripted judge reply: answer text, or an error the call rejects with. */
type Reply = { text: string } | { error: string };

/** A judge model answering each call with the next scripted reply at $0.003, recording each prompt. */
function scriptedJudge(replies: Array<Reply>) {
  const prompts: Array<string> = [];
  const caller: ModelCaller = async (prompt) => {
    prompts.push(prompt);
    const reply = replies[prompts.length - 1] ?? { error: "no reply scripted" };
    if ("error" in reply) {
      throw new Error(reply.error);
    }
    return { response: reply.text, model: { providerID: "azure", id: "model", variant: "high" }, costUSD: 0.003, tokens: { input: 1000, output: 100, reasoning: 40 } };
  };
  const judge = (limits = { timeoutMs: 10_000, signal: new AbortController().signal }) =>
    judgeCase(caller, "blind-1", { rubric, submission: { files: { "README.md": "Docs" }, response: "done" } }, limits);
  return { judge, prompts, caller };
}

/** The prompt the judge model is given for `item`. */
async function promptFor(item: Case): Promise<string> {
  const { caller, prompts } = scriptedJudge([{ text: valid }]);
  await judgeCase(caller, "blind-1", item, { timeoutMs: 10_000, signal: new AbortController().signal });
  return prompts[0] ?? "";
}

describe("judge", () => {
  test("the prompt holds every check and the submission but not the context change", async () => {
    const prompt = await promptFor({ rubric, submission: { files: { "README.md": "Final docs" }, response: "done" } });
    expect(prompt).toContain("Final docs");
    expect(rubric.checks.every((check) => prompt.includes(check.question))).toBe(true);
    expect(prompt).not.toContain("Write for readers.");
  });
});

describe("caseOf", () => {
  const session: SessionReport = {
    response: "Asked which deployment to use.",
    end: { kind: "asked", questions: [{ header: "Target", question: "Which deployment?", options: [{ label: "staging", description: "safe" }, { label: "production" }], multiple: false, custom: true }] },
    models: [],
    filesRead: [],
    costUSD: 0,
    tokens: { input: 0, output: 0, reasoning: 0 },
  };
  const outcome: Extract<Outcome, { kind: "captured" }> = { kind: "captured", trialId: "t", files: { "calls.log": "deploy --dry-run" }, session };

  test("shows the judge the question a session stopped at, the response and the captured files of a response outcome", async () => {
    const prompt = await promptFor(caseOf(rubric, { kind: "response", paths: ["calls.log"] }, outcome));
    for (const shown of ["Which deployment?", "staging", "safe", "production", "Asked which deployment to use.", "deploy --dry-run"]) {
      expect(prompt).toContain(shown);
    }
  });

  test("shows no response for a files outcome", () => {
    const item = caseOf(rubric, { kind: "files", paths: ["calls.log"] }, { ...outcome, session: { ...session, end: { kind: "finished", outcome: "succeeded" } } });
    expect(item.submission).toEqual({ files: { "calls.log": "deploy --dry-run" } });
  });
});

type JsonSchema = { type?: string | undefined; properties?: Record<string, JsonSchema> | undefined; required?: Array<string> | undefined; additionalProperties?: boolean | undefined };
const JsonSchema: z.ZodType<JsonSchema> = z.lazy(() =>
  z.object({ type: z.string().optional(), properties: z.record(z.string(), JsonSchema).optional(), required: z.array(z.string()).optional(), additionalProperties: z.boolean().optional() }),
);

/** Every object schema in `schema`, itself included. */
const objectsOf = (schema: JsonSchema): Array<JsonSchema> =>
  schema.type === "object" ? [schema, ...Object.values(schema.properties ?? {}).flatMap(objectsOf)] : [];

/** The JSON schema the judge's prompt asks its answer to match. */
const answerSchema = (prompt: string) => JsonSchema.parse(JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1)));

describe("verdict", () => {
  const answer = { passed: true, reason: "r" };

  test("the prompt's JSON schema closes every object and requires every property, one per check", async () => {
    const schema = answerSchema(await promptFor({ rubric, submission: { files: {}, response: "done" } }));
    const objects = objectsOf(schema);
    expect(objects.length).toBe(4);
    expect(objects.every((object) => object.additionalProperties === false && JSON.stringify(object.required) === JSON.stringify(Object.keys(object.properties ?? {})))).toBe(true);
    expect(schema.properties?.checks?.required).toEqual(["good", "short"]);
  });

  test("accepts a verdict in one markdown code fence", async () => {
    const { judge } = scriptedJudge([{ text: "```json\n" + JSON.stringify({ checks: { good: answer, short: { passed: false, reason: "r" } } }) + "\n```" }]);
    expect(await judge()).toMatchObject({ kind: "scored", checks: { good: { passed: true }, short: { passed: false } } });
  });

  test("refuses a missing or unknown check and malformed JSON", async () => {
    for (const reply of [
      JSON.stringify({ checks: { good: answer } }),
      JSON.stringify({ checks: { good: answer, short: answer, extra: answer } }),
      '{"checks": {"good": {"passed": true "reason": "r"}}}',
    ]) {
      const { judge } = scriptedJudge([{ text: reply }, { text: reply }]);
      expect(await judge()).toMatchObject({ kind: "error" });
    }
  });
});

/** A scored judgment with these check verdicts. */
const scored = (checks: Record<string, boolean>): Extract<Judgment, { kind: "scored" }> => ({
  kind: "scored",
  blindId: "b",
  checks: Object.fromEntries(Object.entries(checks).map(([id, passed]) => [id, { passed, reason: "r" }])),
  report: { response: "{}", model: { providerID: "azure", id: "model", variant: "high" }, costUSD: 0, tokens: { input: 0, output: 0, reasoning: 0 } },
});

describe("requiredCheckScore", () => {
  const threeRequired: Rubric = {
    ...rubric,
    checks: [...["a", "b", "c"].map((id) => ({ id, question: `${id}?`, required: true })), { id: "extra", question: "extra?", required: false }],
  };

  test("is the fraction of required checks passed, ignoring checks that are only reported", () => {
    expect(
      [
        { a: false, b: false, c: false, extra: true },
        { a: true, b: false, c: false, extra: true },
        { a: true, b: true, c: false, extra: false },
        { a: true, b: true, c: true, extra: false },
      ].map((checks) => requiredCheckScore(threeRequired, scored(checks))),
    ).toEqual([0, 1 / 3, 2 / 3, 1]);
  });

  test("is 1 when the rubric has no required check, as the judgment passes", () => {
    const optionalOnly: Rubric = { ...rubric, checks: [{ id: "short", question: "Is it short?", required: false }] };
    expect(requiredCheckScore(optionalOnly, scored({ short: false }))).toBe(1);
  });
});

/** A judge model that waits for its call to be aborted, then answers `afterAbort`, recording whether each call started aborted. */
function waitingJudge(afterAbort: (signal: AbortSignal) => Promise<ModelReport>) {
  const abortedAtStart: Array<boolean> = [];
  const caller: ModelCaller = async (_prompt, signal = new AbortController().signal) => {
    abortedAtStart.push(signal.aborted);
    if (!signal.aborted) {
      await new Promise((resolve) => {
        signal.addEventListener("abort", resolve, { once: true });
      });
    }
    return afterAbort(signal);
  };
  return { caller, abortedAtStart };
}

describe("judgeCase", () => {
  test("asks the model for the verdict's JSON schema and keeps the call's report", async () => {
    const { judge, prompts } = scriptedJudge([{ text: valid }]);
    const judgment = await judge();
    expect(judgment).toMatchObject({
      kind: "scored",
      blindId: "blind-1",
      checks: { good: { passed: true } },
      report: { response: valid, model: { providerID: "azure", id: "model", variant: "high" }, tokens: { input: 1000, output: 100, reasoning: 40 } },
    });
    expect("invalidReplies" in judgment).toBe(false);
    expect(judgmentCostUSD(judgment)).toBeCloseTo(0.003);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Docs");
    expect(prompts[0]).not.toMatch(/baseline|candidate/);
  });

  test("an invalid reply is judged once more with the same prompt, kept, and counted in the cost", async () => {
    const { judge, prompts } = scriptedJudge([{ text: malformed }, { text: valid }]);
    const judgment = await judge();
    expect(judgment).toMatchObject({ kind: "scored", checks: { good: { passed: true } }, invalidReplies: [{ report: { response: malformed } }] });
    expect(prompts[1]).toBe(prompts[0]);
    expect(judgmentCostUSD(judgment)).toBeCloseTo(0.006);
  });

  test("an empty reply is an invalid reply and is judged once more", async () => {
    const { judge } = scriptedJudge([{ text: " " }, { text: valid }]);
    expect(await judge()).toMatchObject({ kind: "scored", invalidReplies: [{ error: "the judge gave an empty reply" }] });
  });

  test("a second invalid reply gives an error judgment with both replies, and no third call", async () => {
    const { judge, prompts } = scriptedJudge([{ text: malformed }, { text: "no JSON here" }, { text: valid }]);
    const judgment = await judge();
    expect(judgment).toMatchObject({ kind: "error", invalidReplies: [{ report: { response: malformed } }, { report: { response: "no JSON here" } }] });
    expect(prompts).toHaveLength(2);
    expect(judgmentCostUSD(judgment)).toBeCloseTo(0.006);
  });

  test("a failed call is an error judgment that keeps earlier invalid replies and is not retried", async () => {
    const { judge, prompts } = scriptedJudge([{ text: malformed }, { error: "the provider is down" }, { text: valid }]);
    const judgment = await judge();
    expect(judgment).toMatchObject({ kind: "error", error: "the provider is down", invalidReplies: [{ report: { response: malformed } }] });
    expect(prompts).toHaveLength(2);
    expect(judgmentCostUSD(judgment)).toBeCloseTo(0.003);
  });

  test("the retry shares the judgment's time limit with the first call", async () => {
    // The first call uses up the time limit, then still answers with an invalid reply.
    const { caller, abortedAtStart } = waitingJudge(async () => ({ response: malformed, model: { providerID: "azure", id: "model", variant: "high" }, costUSD: 0, tokens: { input: 0, output: 0, reasoning: 0 } }));
    await judgeCase(caller, "blind-1", { rubric, submission: { files: {}, response: "done" } }, { timeoutMs: 50, signal: new AbortController().signal });
    expect(abortedAtStart).toEqual([false, true]);
  });

  test("stopping the run aborts the call and gives an error judgment", async () => {
    const { caller } = waitingJudge(async () => {
      throw new Error("aborted");
    });
    const stop = new AbortController();
    const judging = judgeCase(caller, "blind-1", { rubric, submission: { files: {}, response: "done" } }, { timeoutMs: 10_000, signal: stop.signal });
    stop.abort();
    expect(await judging).toMatchObject({ kind: "error", error: "aborted" });
  });
});

const budgetLimits = (budget: Budget) => ({ timeoutMs: 10_000, signal: new AbortController().signal, budget });

describe("judgeCaseUnderBudget", () => {
  const item = { rubric, submission: { files: {}, response: "done" } };

  test("records what an admitted judgment cost, invalid replies included", async () => {
    const { caller } = scriptedJudge([{ text: malformed }, { text: valid }]);
    const budget = trackBudget(1, new AbortController().signal);
    expect(await judgeCaseUnderBudget(caller, "blind-1", item, budgetLimits(budget))).toMatchObject({ kind: "scored" });
    expect(budget.spent()).toBeCloseTo(0.006);
  });

  test("a spent budget gives a not-started error judgment without calling the judge", async () => {
    const { caller, prompts } = scriptedJudge([{ text: valid }]);
    const budget = trackBudget(0.001, new AbortController().signal);
    budget.spend(0.002);
    expect(await judgeCaseUnderBudget(caller, "blind-1", item, budgetLimits(budget))).toMatchObject({ kind: "error", error: expect.stringMatching(/^not started/) });
    expect(prompts).toEqual([]);
  });
});
