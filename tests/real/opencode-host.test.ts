/**
 * Opt-in checks that judge calls run on the embedded OpenCode host with the credential it stores, against a fake model
 * endpoint so no paid model is called.
 */
import { afterAll, beforeAll, expect, test } from "vitest";
import { judgeOutcome } from "../../src/judgment.ts";
import type { Model, Rubric } from "../../src/models.ts";
import { openModelCaller } from "../../src/opencode/host.ts";
import { startFakeUpstream } from "./fake-upstream.ts";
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
