import { describe, expect, test } from "vitest";
import { resolve } from "node:path";
import { createProgram } from "../src/cli.ts";
import type { CliHandlers } from "../src/cli.ts";
import type { ApiRequest, CalibrateCommand, ExperimentCommand, SkillRequest } from "../src/models.ts";

function program(overrides: Partial<CliHandlers> = {}) {
  const runs: Array<ExperimentCommand> = [];
  const calibrations: Array<CalibrateCommand> = [];
  const requests: Array<string> = [];
  const apiCalls: Array<ApiRequest> = [];
  const skills: Array<SkillRequest> = [];
  const outputs: Array<string> = [];
  const cli = createProgram({
    experiment: async (command) => { runs.push(command); },
    calibrate: async (selection) => { calibrations.push(selection); },
    sessionRunner: async (path) => { requests.push(path); },
    api: async (options) => { apiCalls.push(options); },
    skill: async (request) => { skills.push(request); },
    ...overrides,
  }, { cwd: () => resolve("/project"), home: () => resolve("/home/test") }).configureOutput({
    writeOut: (text) => { outputs.push(text); },
    writeErr: (text) => { outputs.push(text); },
  });
  return { runs, calibrations, requests, apiCalls, skills, outputs, parse: (args: Array<string>) => cli.parseAsync(args, { from: "user" }) };
}

test.each([[], ["unknown"]])("an absent or unknown command fails with help: %j", async (...args) => {
  const cli = program();
  await expect(cli.parse(args)).rejects.toMatchObject({ exitCode: 1 });
  expect(cli.outputs.join("")).toContain("Usage:");
  expect(cli.runs).toEqual([]);
});

test.each(["-h", "--help"])("root help succeeds and omits the internal command: %s", async (flag) => {
  const cli = program();
  await expect(cli.parse([flag])).rejects.toMatchObject({ exitCode: 0 });
  expect(cli.outputs.join("")).not.toContain("internal");
  expect(cli.runs).toEqual([]);
});

test.each(["-v", "--version"])("version succeeds without running anything: %s", async (flag) => {
  const cli = program();
  await expect(cli.parse([flag])).rejects.toMatchObject({ exitCode: 0 });
  expect(cli.outputs.join("").trim()).toMatch(/^\d+\.\d+\.\d+$/);
  expect(cli.runs).toEqual([]);
});

describe("pilot, compare and search", () => {
  test("pilot dispatches typed options, the tasks in order and the parsed judge", async () => {
    const cli = program();
    await cli.parse(["pilot", "benchmark.ts", "--budget-usd", "2.5", "--only", "a", "--only", "b", "--trials", "4", "--concurrency", "2", "--harness", "agy", "--judge", "azure/gpt#high", "--repo", "repo", "--out", "out"]);
    expect(cli.runs).toEqual([{
      command: "pilot", benchmark: "benchmark.ts", budgetUSD: 2.5, tasks: { kind: "only", ids: ["a", "b"] }, trials: 4, concurrency: 2, harness: "agy",
      judge: { providerID: "azure", id: "gpt", variant: "high" }, repo: "repo", out: "out",
    }]);
  });

  test("compare dispatches each candidate's name and path in order, a split and a run to resume", async () => {
    const cli = program();
    await cli.parse(["compare", "benchmark.ts", "--budget-usd", "3", "--candidate", "manual=manual.json", "--candidate", "gepa=runs/x/candidate.patch", "--split", "holdout", "--resume", "2026-12-29T175500Z-a3f9"]);
    expect(cli.runs).toEqual([{
      command: "compare", benchmark: "benchmark.ts", budgetUSD: 3, tasks: { kind: "split", split: "holdout" }, resume: "2026-12-29T175500Z-a3f9",
      candidates: [{ name: "manual", path: "manual.json" }, { name: "gepa", path: "runs/x/candidate.patch" }],
    }]);
  });

  test("search selects every task by default", async () => {
    const cli = program();
    await cli.parse(["search", "benchmark.ts", "--budget-usd", "3"]);
    expect(cli.runs).toEqual([{ command: "search", benchmark: "benchmark.ts", budgetUSD: 3, tasks: { kind: "all" } }]);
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
    expect(cli.runs).toEqual([]);
  });

  test.each(["manual", "manual=", "=manual.json"])("a --candidate other than <name>=<path> fails saying so: %s", async (value) => {
    const cli = program();
    await expect(cli.parse(["compare", "benchmark.ts", "--budget-usd", "1", "--candidate", value])).rejects.toMatchObject({ exitCode: 1 });
    expect(cli.outputs.join("")).toContain("expected <name>=<path>");
    expect(cli.runs).toEqual([]);
  });
});

describe("calibrate", () => {
  test("dispatches the benchmark, budget, tasks and case IDs in order, judge, concurrency and repository", async () => {
    const cli = program();
    await cli.parse(["calibrate", "benchmark.ts", "--budget-usd", "0.5", "--only", "notes", "--only", "docs", "--case", "good", "--case", "bad", "--concurrency", "2", "--judge", "azure/gpt", "--repo", "repo"]);
    expect(cli.calibrations).toEqual([{ benchmark: "benchmark.ts", budgetUSD: 0.5, only: ["notes", "docs"], cases: ["good", "bad"], concurrency: 2, judge: { providerID: "azure", id: "gpt" }, repo: "repo" }]);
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
    expect(cli.calibrations).toEqual([]);
  });
});

test("the internal command dispatches only the request path", async () => {
  const cli = program();
  await cli.parse(["internal", "session-runner", "/state/request.json"]);
  expect(cli.requests).toEqual(["/state/request.json"]);
  expect(cli.runs).toEqual([]);
});

test.each(["get", "GET"])("api forwards a normalized %s method, path and output directory", async (method) => {
  const cli = program();
  await cli.parse(["api", method, "/api/run/some-id", "--out", "a=b"]);
  expect(cli.apiCalls).toEqual([{ method: "GET", path: "/api/run/some-id", out: "a=b" }]);
});

test.each([
  [["api", "run.get"]],
  [["api", "get"]],
  [["api", "get", "/api/run", "--param", "out=a"]],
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
  { args: ["list"], request: { kind: "list" } },
  { args: ["show", "agent-eval"], request: { kind: "show", name: "agent-eval", file: "SKILL.md" } },
  { args: ["show", "agent-eval", "references/guide.md"], request: { kind: "show", name: "agent-eval", file: "references/guide.md" } },
  { args: ["path", "agent-eval"], request: { kind: "path", name: "agent-eval" } },
])("routes skill $args to the injected handler", async ({ args, request }) => {
  const cli = program();
  await cli.parse(["skill", ...args]);
  expect(cli.skills).toEqual([request]);
});

test.each([
  { flags: [], directory: "/project/.agents/skills" },
  { flags: ["--global"], directory: "/home/test/.agents/skills" },
  { flags: ["--dir", "custom"], directory: "/project/custom" },
])("installs a skill in $directory", async ({ flags, directory }) => {
  const cli = program();
  await cli.parse(["skill", "install", "agent-eval", ...flags]);
  expect(cli.skills).toEqual([{ kind: "install", name: "agent-eval", directory, force: false }]);
});

test("conflicting install targets do not dispatch", async () => {
  const cli = program();
  await expect(cli.parse(["skill", "install", "agent-eval", "--global", "--dir", "custom"])).rejects.toMatchObject({ exitCode: 1 });
  expect(cli.skills).toEqual([]);
});
