import { describe, expect, test } from "vitest";
import { resolve } from "node:path";
import { z } from "zod";
import { createProgram } from "../src/cli.ts";
import type { CliHandlers } from "../src/cli.ts";
import type { ApiOutput } from "../src/api/index.ts";
import type { ApiRequest } from "../src/models.ts";

type Sent = { method: string; path: string; out?: string | undefined; body?: unknown; results: string };

/** A CLI whose API replies with `reply(request)`, recording each request with its decoded inline body, and what it writes. */
function program(reply: (request: ApiRequest) => ApiOutput = () => ({})) {
  const sent: Array<Sent> = [];
  const apiCalls: Array<ApiRequest> = [];
  const requests: Array<string> = [];
  const outputs: Array<string> = [];
  const written: Array<string> = [];
  const exitCodes: Array<number> = [];
  const handlers: CliHandlers = {
    sessionRunner: async (path) => { requests.push(path); },
    api: async (request, results) => {
      apiCalls.push(request);
      const { data, ...rest } = request;
      sent.push({ ...rest, ...(data?.kind === "inline" && { body: z.json().parse(JSON.parse(data.text)) }), results });
      return reply(request);
    },
  };
  const cli = createProgram(handlers, {
    cwd: () => resolve("/project"), home: () => resolve("/home/test"), write: async (text) => void written.push(text), setExitCode: (code) => void exitCodes.push(code),
  }).configureOutput({
    writeOut: (text) => { outputs.push(text); },
    writeErr: (text) => { outputs.push(text); },
  });
  return { sent, apiCalls, requests, outputs, written, exitCodes, parse: (args: Array<string>) => cli.parseAsync(args, { from: "user" }) };
}

test.each([[], ["unknown"]])("an absent or unknown command fails with help: %j", async (...args) => {
  const cli = program();
  await expect(cli.parse(args)).rejects.toMatchObject({ exitCode: 1 });
  expect(cli.outputs.join("")).toContain("Usage:");
  expect(cli.sent).toEqual([]);
});

test.each(["-h", "--help"])("root help succeeds and omits the internal command: %s", async (flag) => {
  const cli = program();
  await expect(cli.parse([flag])).rejects.toMatchObject({ exitCode: 0 });
  expect(cli.outputs.join("")).not.toContain("internal");
  expect(cli.sent).toEqual([]);
});

test.each(["-v", "--version"])("version succeeds without running anything: %s", async (flag) => {
  const cli = program();
  await expect(cli.parse([flag])).rejects.toMatchObject({ exitCode: 0 });
  expect(cli.outputs.join("").trim()).toMatch(/^\d+\.\d+\.\d+$/);
  expect(cli.sent).toEqual([]);
});

describe("pilot, compare and search", () => {
  test("pilot posts its typed options, the tasks in order and the parsed judge, streaming results to stdout and printing nothing more", async () => {
    const cli = program();
    await cli.parse(["pilot", "benchmark.ts", "--budget-usd", "2.5", "--only", "a", "--only", "b", "--trials", "4", "--concurrency", "2", "--harness", "agy", "--judge", "azure/gpt#high", "--repo", "repo", "--out", "out"]);
    expect(cli.sent).toEqual([{
      method: "POST", path: "/api/runs/pilot", out: "out", results: "stdout",
      body: { benchmark: "benchmark.ts", budgetUSD: 2.5, tasks: { kind: "only", ids: ["a", "b"] }, trials: 4, concurrency: 2, harness: "agy", judge: { providerID: "azure", id: "gpt", variant: "high" }, repo: "repo" },
    }]);
    expect(cli.written).toEqual([]);
  });

  test("compare posts each candidate's name and file path in order, and a split", async () => {
    const cli = program();
    await cli.parse(["compare", "benchmark.ts", "--budget-usd", "3", "--candidate", "manual=manual.json", "--candidate", "gepa=runs/x/candidate.patch", "--split", "holdout"]);
    expect(cli.sent).toEqual([{
      method: "POST", path: "/api/runs/compare", results: "stdout",
      body: {
        benchmark: "benchmark.ts", budgetUSD: 3, tasks: { kind: "split", split: "holdout" },
        candidates: [{ name: "manual", kind: "file", path: "manual.json" }, { name: "gepa", kind: "file", path: "runs/x/candidate.patch" }],
      },
    }]);
  });

  test.each(["pilot", "compare"])("%s --resume posts the same body with its command to the run's resume route", async (command) => {
    const cli = program();
    const candidates = command === "compare" ? ["--candidate", "manual=manual.json"] : [];
    await cli.parse([command, "benchmark.ts", "--budget-usd", "3", ...candidates, "--resume", "2026-12-29T175500Z-a3f9"]);
    expect(cli.sent).toEqual([{
      method: "POST", path: "/api/runs/2026-12-29T175500Z-a3f9/resume", results: "stdout",
      body: { command, benchmark: "benchmark.ts", budgetUSD: 3, tasks: { kind: "all" }, ...(command === "compare" && { candidates: [{ name: "manual", kind: "file", path: "manual.json" }] }) },
    }]);
  });

  test("search posts every task by default", async () => {
    const cli = program();
    await cli.parse(["search", "benchmark.ts", "--budget-usd", "3"]);
    expect(cli.sent).toEqual([{ method: "POST", path: "/api/runs/search", results: "stdout", body: { benchmark: "benchmark.ts", budgetUSD: 3, tasks: { kind: "all" } } }]);
  });

  test.each([
    [["run", "benchmark.ts", "--budget-usd", "1"]],
    [["pilot", "benchmark.ts"]],
    [["pilot", "--budget-usd", "1"]],
    [["pilot", "benchmark.ts", "--budget-usd", "0"]],
    [["pilot", "benchmark.ts", "--budget-usd", "Infinity"]],
    [["pilot", "benchmark.ts", "--budget-usd", "1", "--only", ""]],
    [["pilot", "benchmark.ts", "--budget-usd", "1", "--trials", "1.5"]],
    [["pilot", "benchmark.ts", "--budget-usd", "1", "--concurrency", "-1"]],
    [["pilot", "benchmark.ts", "--budget-usd", "1", "--only", "a", "--split", "search"]],
    [["pilot", "benchmark.ts", "--budget-usd", "1", "--split", "other"]],
    [["pilot", "benchmark.ts", "--budget-usd", "1", "--judge", "gpt"]],
    [["pilot", "benchmark.ts", "--budget-usd", "1", "--resume", "2026-12-29T175500Z"]],
    [["pilot", "benchmark.ts", "--budget-usd", "1", "--candidate", "manual=manual.json"]],
    [["compare", "benchmark.ts", "--budget-usd", "1"]],
    [["compare", "benchmark.ts", "--budget-usd", "1", "--candidate", "baseline=b.json"]],
    [["compare", "benchmark.ts", "--budget-usd", "1", "--candidate", "a=a.json", "--candidate", "a=b.json"]],
    [["search", "benchmark.ts", "--budget-usd", "1", "--trials", "2"]],
    [["search", "benchmark.ts", "--budget-usd", "1", "--resume", "2026-12-29T175500Z-a3f9"]],
  ])("invalid inputs do not dispatch: %j", async (args) => {
    const cli = program();
    await expect(cli.parse(args)).rejects.toMatchObject({ exitCode: 1 });
    expect(cli.sent).toEqual([]);
  });

  test.each(["manual", "manual=", "=manual.json"])("a --candidate other than <name>=<path> fails saying so: %s", async (value) => {
    const cli = program();
    await expect(cli.parse(["compare", "benchmark.ts", "--budget-usd", "1", "--candidate", value])).rejects.toMatchObject({ exitCode: 1 });
    expect(cli.outputs.join("")).toContain("expected <name>=<path>");
    expect(cli.sent).toEqual([]);
  });
});

/** A calibration result, calibrated or not. */
const result = (calibrated: boolean) => ({
  model: { providerID: "azure", id: "gpt" }, calibrated, results: [],
  totals: { cases: 1, matched: calibrated ? 1 : 0, mismatched: calibrated ? 0 : 1, errors: 0, spentUSD: 0, stopped: false, overBudget: false },
});

describe("calibrate", () => {
  test("posts the benchmark, budget, tasks and case IDs in order, judge, concurrency and repository, and prints the result", async () => {
    const cli = program(() => result(true));
    await cli.parse(["calibrate", "benchmark.ts", "--budget-usd", "0.5", "--only", "notes", "--only", "docs", "--case", "good", "--case", "bad", "--concurrency", "2", "--judge", "azure/gpt", "--repo", "repo"]);
    expect(cli.sent).toEqual([{
      method: "POST", path: "/api/calibrate", results: "stdout",
      body: { kind: "benchmark", benchmark: "benchmark.ts", budgetUSD: 0.5, only: ["notes", "docs"], cases: ["good", "bad"], concurrency: 2, judge: { providerID: "azure", id: "gpt" }, repo: "repo" },
    }]);
    expect(cli.written.map((line) => JSON.parse(line) as unknown)).toEqual([result(true)]);
    expect(cli.exitCodes).toEqual([]);
  });

  test("a judge that is not calibrated exits with 1 after printing the result", async () => {
    const cli = program(() => result(false));
    await cli.parse(["calibrate", "benchmark.ts", "--budget-usd", "1"]);
    expect(cli.written.map((line) => JSON.parse(line) as unknown)).toEqual([result(false)]);
    expect(cli.exitCodes).toEqual([1]);
  });

  test.each([
    [["calibrate", "benchmark.ts"]],
    [["calibrate", "--budget-usd", "1"]],
    [["calibrate", "benchmark.ts", "--budget-usd", "0"]],
    [["calibrate", "benchmark.ts", "--budget-usd", "1", "--case", "Not An ID"]],
    [["calibrate", "benchmark.ts", "--budget-usd", "1", "--concurrency", "0"]],
    [["calibrate", "benchmark.ts", "--budget-usd", "1", "--harness", "opencode"]],
  ])("invalid inputs do not dispatch: %j", async (args) => {
    const cli = program();
    await expect(cli.parse(args)).rejects.toMatchObject({ exitCode: 1 });
    expect(cli.sent).toEqual([]);
  });
});

test("the internal command dispatches only the request path", async () => {
  const cli = program();
  await cli.parse(["internal", "session-runner", "/state/request.json"]);
  expect(cli.requests).toEqual(["/state/request.json"]);
  expect(cli.sent).toEqual([]);
});

test.each(["get", "GET"])("api forwards a normalized %s method, path and output directory, with run results on stderr, and prints the reply", async (method) => {
  const cli = program(() => ({ id: "some-id" }));
  await cli.parse(["api", method, "/api/runs/some-id", "--out", "a=b"]);
  expect(cli.sent).toEqual([{ method: "GET", path: "/api/runs/some-id", out: "a=b", results: "stderr" }]);
  expect(cli.written).toEqual(['{"id":"some-id"}\n']);
});

test.each([
  [["api", "run.get"]],
  [["api", "get"]],
  [["api", "get", "/api/runs", "--param", "out=a"]],
])("invalid API arguments do not dispatch: %j", async (args) => {
  const cli = program();
  await expect(cli.parse(args)).rejects.toMatchObject({ exitCode: 1 });
  expect(cli.apiCalls).toEqual([]);
});

test("api forwards the judge's data source for decoding by the API handler", async () => {
  const cli = program();
  await cli.parse(["api", "post", "/api/judge", "--data", "@file.json"]);
  expect(cli.apiCalls).toEqual([{ method: "POST", path: "/api/judge", data: { kind: "file", path: "file.json" } }]);
});

test.each([
  { args: ["list"], path: "/api/skills", reply: [{ name: "agent-eval", path: "/skills/agent-eval" }, { name: "other", path: "/skills/other" }], written: "agent-eval\nother\n" },
  { args: ["show", "agent-eval"], path: "/api/skills/agent-eval?file=SKILL.md", reply: { name: "agent-eval", path: "/skills/agent-eval", file: "SKILL.md", content: "entry" }, written: "entry" },
  { args: ["show", "agent-eval", "references/guide.md"], path: "/api/skills/agent-eval?file=references%2Fguide.md", reply: { name: "agent-eval", path: "/skills/agent-eval", file: "references/guide.md", content: "guide\n" }, written: "guide\n" },
  { args: ["path", "agent-eval"], path: "/api/skills/agent-eval", reply: { name: "agent-eval", path: "/skills/agent-eval", file: "SKILL.md", content: "entry" }, written: "/skills/agent-eval\n" },
])("skill $args gets $path and prints it as text", async ({ args, path, reply, written }) => {
  const cli = program(() => reply);
  await cli.parse(["skill", ...args]);
  expect(cli.sent).toEqual([{ method: "GET", path, results: "stderr" }]);
  expect(cli.written.join("")).toBe(written);
});

test.each([
  { flags: [], directory: "/project/.agents/skills" },
  { flags: ["--global"], directory: "/home/test/.agents/skills" },
  { flags: ["--dir", "custom"], directory: "/project/custom" },
])("installs a skill in $directory and prints where", async ({ flags, directory }) => {
  const cli = program(() => ({ name: "agent-eval", destination: resolve(directory, "agent-eval") }));
  await cli.parse(["skill", "install", "agent-eval", ...flags]);
  expect(cli.sent).toEqual([{ method: "POST", path: "/api/skills/agent-eval/install", results: "stderr", body: { directory: resolve(directory), force: false } }]);
  expect(cli.written).toEqual([`${resolve(directory, "agent-eval")}\n`]);
});

test("conflicting install targets do not dispatch", async () => {
  const cli = program();
  await expect(cli.parse(["skill", "install", "agent-eval", "--global", "--dir", "custom"])).rejects.toMatchObject({ exitCode: 1 });
  expect(cli.sent).toEqual([]);
});
