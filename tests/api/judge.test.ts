import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { api } from "../../src/api/index.ts";
import type { ApiContext } from "../../src/api/index.ts";
import type { ModelCaller } from "../../src/harness/model-calls.ts";
import { apiContext } from "./context.ts";

const model = { providerID: "azure", id: "model", variant: "high" } as const;

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "evals-api-judge-"));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

const judgeInput = {
  model,
  case: {
    rubric: { task: "Write a note.", materials: "Task material.", example: "Example note.", checks: [{ id: "clear", question: "Is the note clear?", required: true }] },
    submission: { files: { "note.md": "The known note." }, response: "Done." },
  },
};
const checks = { clear: { passed: true, reason: "The note is clear." } };
const judge = { method: "POST", path: "/api/judge" } as const;
const inline = (text: string) => ({ kind: "inline", text }) as const;
/** Model calls answered by `call`, recording the models opened and whether they were released. */
function testModels(call: ModelCaller) {
  const opened: Array<unknown> = [];
  const released: Array<boolean> = [];
  const openModelCaller: ApiContext["openModelCaller"] = async (model) => {
    opened.push(model);
    return { call, [Symbol.asyncDispose]: async () => void released.push(true) };
  };
  return { openModelCaller, opened, released };
}

function modelReply(reply: string) {
  return { response: reply, model: { ...model }, costUSD: 0.00025, tokens: { input: 200, output: 50, reasoning: 10 } };
}

test("judge asks the model about the blind submission, releases the model and returns the scored judgment and usage", async () => {
  const models = testModels(async (prompt) => {
    expect(prompt).toContain(judgeInput.case.submission.files["note.md"]);
    expect(prompt).not.toContain("calibration");
    return modelReply(JSON.stringify({ checks }));
  });
  const response = await api(
    { ...judge, data: inline(JSON.stringify({ ...judgeInput, blindId: "calibration", timeoutMinutes: 1 })) },
    new AbortController().signal,
    apiContext(cwd, { openModelCaller: models.openModelCaller }),
  );
  expect(response).toMatchObject({ kind: "scored", blindId: "calibration", checks, report: { tokens: { input: 200, output: 50, reasoning: 10 }, costUSD: 0.00025 } });
  expect(models.opened).toEqual([model]);
  expect(models.released).toEqual([true]);
});

test("judge resolves the data file relative to the caller and generates an ID", async () => {
  const judgment = await api(
    { ...judge, data: { kind: "file", path: "nested/judge.json" } },
    new AbortController().signal,
    apiContext(cwd, {
      readDataFile: async (path) => {
        expect(path).toBe(join(cwd, "nested", "judge.json"));
        return JSON.stringify(judgeInput);
      },
      openModelCaller: testModels(async () => modelReply(JSON.stringify({ checks }))).openModelCaller,
    }),
  );
  expect(judgment).toMatchObject({ kind: "scored", blindId: expect.stringMatching(/^[0-9a-f]{12}$/) });
});

test("judge reads its data from stdin", async () => {
  const judgment = await api(
    { ...judge, data: { kind: "stdin" } },
    new AbortController().signal,
    apiContext(cwd, {
      readStdin: async () => JSON.stringify(judgeInput),
      openModelCaller: testModels(async () => modelReply(JSON.stringify({ checks }))).openModelCaller,
    }),
  );
  expect(judgment).toMatchObject({ kind: "scored", checks });
});

test("judge returns each invalid reply after one retry", async () => {
  const judgment = await api(
    { ...judge, data: inline(JSON.stringify(judgeInput)) },
    new AbortController().signal,
    apiContext(cwd, { openModelCaller: testModels(async () => modelReply("not a verdict")).openModelCaller }),
  );
  expect(judgment).toMatchObject({
    kind: "error",
    invalidReplies: [{ report: { response: "not a verdict" } }, { report: { response: "not a verdict" } }],
  });
});

test("invalid or missing data fails before resolving credentials", async () => {
  const signal = new AbortController().signal;
  await expect(api(judge, signal, apiContext(cwd))).rejects.toThrow(/requires --data/);
  await expect(api({ ...judge, data: inline("not JSON") }, signal, apiContext(cwd))).rejects.toThrow(/valid JSON/);
  await expect(api({ ...judge, data: inline(JSON.stringify({ ...judgeInput, case: { ...judgeInput.case, submission: { files: {}, trialId: "would unblind" } } })) }, signal, apiContext(cwd)))
    .rejects.toThrow(/trialId/);
});

test("GET rejects data before reading the file", async () => {
  await expect(api({ method: "GET", path: "/api/doc", data: { kind: "file", path: "file" } }, new AbortController().signal, apiContext(cwd)))
    .rejects.toThrow(/does not accept --data/);
});

test("cancellation aborts an in-flight judge request", async () => {
  const stop = new AbortController();
  const started = Promise.withResolvers<void>();
  const judgment = api(
    { ...judge, data: inline(JSON.stringify(judgeInput)) },
    stop.signal,
    apiContext(cwd, {
      openModelCaller: testModels(async (_prompt, signal) => {
        started.resolve();
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("cancelled request")), { once: true });
        });
      }).openModelCaller,
    }),
  );
  await started.promise;
  stop.abort();
  expect(await judgment).toMatchObject({ kind: "error", error: "cancelled request" });
});

const calibrateInput = {
  kind: "inline",
  suite: {
    model,
    tasks: {
      notes: {
        rubric: judgeInput.case.rubric,
        cases: [
          { id: "clear", submission: { files: { "note.md": "A clear note." } }, expect: { kind: "pass" } },
          { id: "muddled", submission: { files: { "note.md": "A muddled note." } }, expect: { kind: "fail" } },
        ],
      },
    },
  },
  budgetUSD: 1,
};
const calibrate = { method: "POST", path: "/api/calibrate" } as const;

test("calibrate judges every case through one host for the suite's model, releases it and returns the result", async () => {
  const models = testModels(async (prompt) => modelReply(JSON.stringify({ checks: { clear: { passed: !prompt.includes("muddled"), reason: "r" } } })));
  const result = await api({ ...calibrate, data: inline(JSON.stringify(calibrateInput)) }, new AbortController().signal, apiContext(cwd, { openModelCaller: models.openModelCaller }));
  expect(result).toMatchObject({ model, calibrated: true, totals: { cases: 2, matched: 2 } });
  expect(models.opened).toEqual([model]);
  expect(models.released).toEqual([true]);
});

test("calibrate judges a benchmark's calibration cases with the config's model unless the body names a judge", async () => {
  const rubric = judgeInput.case.rubric;
  const authored = {
    problem: "Agents write unclear notes.", fixture: { baseCommit: "a".repeat(40), changeCommit: "b".repeat(40), exclude: [], baseEdits: [] },
    tasks: { notes: { execution: { prompt: "Write.", withheld: [], outcome: { kind: "response" } }, judgment: rubric, target: 1, calibration: calibrateInput.suite.tasks.notes.cases } },
  };
  await writeFile(join(cwd, "bench.mjs"), `export default async () => (${JSON.stringify(authored)});`);
  const models = testModels(async (prompt) => modelReply(JSON.stringify({ checks: { clear: { passed: !prompt.includes("muddled"), reason: "r" } } })));
  const host = apiContext(cwd, { openModelCaller: models.openModelCaller, loadConfig: async () => ({ model }), git: () => async () => Buffer.alloc(0) });
  const body = { kind: "benchmark", benchmark: "bench.mjs", budgetUSD: 1, cases: ["clear"] };
  expect(await api({ ...calibrate, data: inline(JSON.stringify(body)) }, new AbortController().signal, host)).toMatchObject({ model, calibrated: true, totals: { cases: 1 } });
  const judge = { providerID: "other", id: "judge" };
  expect(await api({ ...calibrate, data: inline(JSON.stringify({ ...body, judge })) }, new AbortController().signal, host)).toMatchObject({ model: judge });
  expect(models.opened).toEqual([model, judge]);
});

test.each([
  { name: "an unknown task", body: { ...calibrateInput, only: ["missing"] }, message: /no task missing/ },
  { name: "an unknown case", body: { ...calibrateInput, cases: ["missing"] }, message: /no case missing/ },
])("calibrate with $name fails before opening a host", async ({ body, message }) => {
  await expect(api({ ...calibrate, data: inline(JSON.stringify(body)) }, new AbortController().signal, apiContext(cwd))).rejects.toThrow(message);
});
