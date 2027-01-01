import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { api } from "../src/api.ts";
import type { ApiContext } from "../src/api.ts";
import { RunRecord } from "../src/models.ts";
import type { ModelCaller } from "../src/harness/model-calls.ts";

const id = "2026-12-26T120000Z-0a1b";
const fixture = { baseCommit: "a".repeat(40), changeCommit: "b".repeat(40), exclude: [], baseEdits: [] };
const task = {
  execution: { prompt: "Write a note.", withheld: [], outcome: { kind: "response" }, fixture, permissions: [] },
  judgment: { checks: { required: [], reported: [], precision: [], recall: [] } },
  experiment: { trialsPerVariant: 1, target: 1 },
} as const;
const model = { providerID: "azure", id: "model", variant: "high" } as const;
const invocation = { started: "2026-12-26T12:00:00.000Z", budgetUSD: 1, concurrency: 1 };
const record = RunRecord.parse({
  command: "pilot",
  status: "finished",
  run: { id, started: "2026-12-26T12:00:00.000Z", benchmark: { path: "experiment.ts" }, harness: "opencode" },
  finished: "2026-12-26T12:00:30.000Z",
  problem: "Agents write notes nobody reads.",
  environment: { runtime: { platform: "linux", node: "26.8.1" }, model },
  execution: { harness: { kind: "opencode", model, agent: "build" }, sessionTimeoutMinutes: 30, maxStepsPerSession: 200 },
  judgment: { judgmentTimeoutMinutes: 15, judgmentsPerOutcome: 1 },
  experiment: { order: "shuffled", acceptance: "higher-than-baseline-and-at-least-target" },
  tasks: { first: task, second: task },
  invocations: [{ status: "finished", ...invocation, finished: "2026-12-26T12:00:30.000Z", spentUSD: 0.25, stopped: true, overBudget: false }],
  totals: { spentUSD: 0.25, stopped: true, overBudget: false },
});

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "evals-api-"));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

async function unexpected(): Promise<never> {
  throw new Error("unexpected effect");
}

function context(overrides: Partial<ApiContext> = {}): ApiContext {
  return {
    cwd,
    runsDir: async (out) => join(cwd, out ?? "default"),
    readStdin: unexpected,
    readDataFile: unexpected,
    openModelCaller: unexpected,
    progress: { write: () => {} },
    ...overrides,
  };
}

function request(path: string, out?: string) {
  return api({ method: "GET", path, out }, new AbortController().signal, context());
}

async function artifact(path: string, value: unknown) {
  const file = join(cwd, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

test("documents all registered methods, paths, and their generated schemas without resolving the runs directory", async () => {
  const document = await api({ method: "GET", path: "/api/doc" }, new AbortController().signal, context({ runsDir: unexpected }));
  expect(document).toMatchObject([
    { method: "GET", path: "/api/doc", output: { type: "array" } },
    { method: "GET", path: "/api/schema/suite", output: { type: "object" } },
    { method: "GET", path: "/api/run", output: { type: "array" } },
    { method: "GET", path: "/api/run/:id", parameters: { required: ["id"] }, output: { allOf: expect.any(Array) } },
    { method: "GET", path: "/api/run/:id/result", output: { type: "object", properties: { tasks: {}, holdout: {} } } },
    {
      method: "POST", path: "/api/judge",
      body: { required: ["model", "case"], properties: { case: { required: ["rubric", "submission"] }, timeoutMinutes: { default: 15 } } },
      output: { oneOf: expect.arrayContaining([expect.objectContaining({ properties: expect.objectContaining({ checks: expect.anything(), report: expect.anything() }) })]) },
    },
    {
      method: "POST", path: "/api/calibrate",
      body: { required: expect.arrayContaining(["suite", "budgetUSD"]), properties: { suite: { required: ["model", "tasks"] } } },
      output: { required: expect.arrayContaining(["calibrated", "totals", "results"]) },
    },
  ]);
});

test("returns the JSON Schema of a benchmark's input", async () => {
  expect(await request("/api/schema/suite")).toMatchObject({
    type: "object",
    required: expect.arrayContaining(["problem", "tasks"]),
    properties: { problem: { type: "string", minLength: 1 }, tasks: { type: "object" } },
  });
});

test("lists recorded runs newest first in the default runs directory, started or finished, and omits a directory without a record", async () => {
  const older = "2026-12-25T120000Z-ffff";
  const olderRun = RunRecord.parse({ ...record, status: "started", invocations: [{ status: "started", ...invocation }], run: { ...record.run, id: older, started: "2026-12-25T12:00:00.000Z" } });
  await artifact(`default/${older}/run.json`, olderRun);
  await artifact(`default/${id}/run.json`, record);
  await artifact("default/2026-12-27T120000Z-0000/first/result.json", {});
  expect(await request("/api/run")).toEqual([{ ...record.run, command: "pilot", status: "finished" }, { ...olderRun.run, command: "pilot", status: "started" }]);
});

test("a missing or empty runs directory lists no runs", async () => {
  expect(await request("/api/run", "custom")).toEqual([]);
  await mkdir(join(cwd, "custom"));
  expect(await request("/api/run", "custom")).toEqual([]);
});

test("a concrete path selects the recorded environment and totals in an explicit runs directory", async () => {
  await artifact(`custom=path/${id}/run.json`, record);
  expect(await request(`/api/run/${id}`, "custom=path")).toEqual(record);
});

test("returns only recorded tasks and the holdout if present", async () => {
  await artifact(`custom/${id}/run.json`, record);
  const result = { experimentId: "first", target: 1, baseline: { trials: 1, scored: 1, passes: 1, passRate: 1, checks: { done: { required: true, kind: "recall", scored: 1, passes: 1 } } }, candidates: {} };
  await artifact(`custom/${id}/first/result.json`, result);
  const get = () => request(`/api/run/${id}/result`, "custom");
  expect(await get()).toEqual({ tasks: { first: result }, holdout: null });
  const holdout = { tasks: ["first"], baseline: { trials: 1, passes: 1 }, candidates: {} };
  await artifact(`custom/${id}/holdout.json`, holdout);
  expect(await get()).toEqual({ tasks: { first: result }, holdout });
});

test("rejects an unknown path or a method that does not apply to it", async () => {
  await expect(request("/api/unknown")).rejects.toThrow(/unknown API route/);
  await expect(api({ method: "POST", path: "/api/doc" }, new AbortController().signal, context())).rejects.toThrow(/unknown API route/);
});

test("rejects --out on routes that do not read runs", async () => {
  await expect(request("/api/doc", "custom")).rejects.toThrow(/does not accept --out/);
});

test("rejects an ID that is not a run identifier", async () => {
  await expect(request("/api/run/not-a-run-id")).rejects.toThrow(/id/);
});

test("rejects a linked artifact outside the selected runs directory", async () => {
  await artifact("outside.json", record);
  await mkdir(join(cwd, "custom", id), { recursive: true });
  await symlink(join(cwd, "outside.json"), join(cwd, "custom", id, "run.json"));
  await expect(request(`/api/run/${id}`, "custom")).rejects.toThrow(/outside the runs directory/);
});

test("a missing recorded run fails", async () => {
  await mkdir(join(cwd, "custom"));
  await expect(request(`/api/run/${id}`, "custom")).rejects.toThrow(/no recorded run/);
});

test("an invalid run artifact fails instead of appearing in the list", async () => {
  const { environment: _, ...missing } = record;
  await artifact(`custom/${id}/run.json`, missing);
  await expect(request("/api/run", "custom")).rejects.toThrow(/environment/);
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
    context({ openModelCaller: models.openModelCaller }),
  );
  expect(response).toMatchObject({ kind: "scored", blindId: "calibration", checks, report: { tokens: { input: 200, output: 50, reasoning: 10 }, costUSD: 0.00025 } });
  expect(models.opened).toEqual([model]);
  expect(models.released).toEqual([true]);
});

test("judge resolves the data file relative to the caller and generates an ID", async () => {
  const judgment = await api(
    { ...judge, data: { kind: "file", path: "nested/judge.json" } },
    new AbortController().signal,
    context({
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
    context({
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
    context({ openModelCaller: testModels(async () => modelReply("not a verdict")).openModelCaller }),
  );
  expect(judgment).toMatchObject({
    kind: "error",
    invalidReplies: [{ report: { response: "not a verdict" } }, { report: { response: "not a verdict" } }],
  });
});

test("invalid or missing data fails before resolving credentials", async () => {
  const signal = new AbortController().signal;
  await expect(api(judge, signal, context())).rejects.toThrow(/requires --data/);
  await expect(api({ ...judge, data: inline("not JSON") }, signal, context())).rejects.toThrow(/valid JSON/);
  await expect(api({ ...judge, data: inline(JSON.stringify({ ...judgeInput, case: { ...judgeInput.case, submission: { files: {}, trialId: "would unblind" } } })) }, signal, context()))
    .rejects.toThrow(/trialId/);
});

test("GET rejects data before reading the file", async () => {
  await expect(api({ method: "GET", path: "/api/doc", data: { kind: "file", path: "file" } }, new AbortController().signal, context()))
    .rejects.toThrow(/does not accept --data/);
});

test("cancellation aborts an in-flight judge request", async () => {
  const stop = new AbortController();
  const started = Promise.withResolvers<void>();
  const judgment = api(
    { ...judge, data: inline(JSON.stringify(judgeInput)) },
    stop.signal,
    context({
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
  const result = await api({ ...calibrate, data: inline(JSON.stringify(calibrateInput)) }, new AbortController().signal, context({ openModelCaller: models.openModelCaller }));
  expect(result).toMatchObject({ model, calibrated: true, totals: { cases: 2, matched: 2 } });
  expect(models.opened).toEqual([model]);
  expect(models.released).toEqual([true]);
});

test.each([
  { name: "an unknown task", body: { ...calibrateInput, only: ["missing"] }, message: /no task missing/ },
  { name: "an unknown case", body: { ...calibrateInput, cases: ["missing"] }, message: /no case missing/ },
])("calibrate with $name fails before opening a host", async ({ body, message }) => {
  await expect(api({ ...calibrate, data: inline(JSON.stringify(body)) }, new AbortController().signal, context())).rejects.toThrow(message);
});
