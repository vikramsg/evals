import { describe, expect, test } from "vitest";
import { ContextOptimization, FixturePath, ModelSpec, Benchmark, BenchmarkTaskExecution, UpstreamRepository } from "../src/models.ts";

describe("FixturePath", () => {
  test("accepts nested relative paths", () => {
    expect(FixturePath.safeParse("lib/README.md").success).toBe(true);
  });

  test("rejects paths that could leave the fixture", () => {
    for (const path of ["../AGENTS.md", "/etc/passwd", "lib/../../x", "lib//README.md", "./AGENTS.md", String.raw`a\b`]) {
      expect(FixturePath.safeParse(path).success).toBe(false);
    }
  });
});

const optimization = (editablePaths: Array<string>) => ({ editablePaths, maxProposals: 3, trialsPerProposal: 2 });

describe("ContextOptimization", () => {
  const single = optimization(["REVIEW.md"]);

  test("accepts searches over one or several editable files", () => {
    const several = optimization(["REVIEW.md", "AGENTS.md"]);
    expect(ContextOptimization.parse(single)).toEqual(single);
    expect(ContextOptimization.parse(several)).toEqual(several);
  });

  test("refuses unknown keys, non-positive or non-integer limits, and missing, unsafe or repeated paths", () => {
    for (const input of [
      { ...single, optimizer: "gepa" },
      { ...single, maxProposals: 0 },
      { ...single, trialsPerProposal: 1.5 },
      { ...single, editablePaths: [] },
      { ...single, editablePaths: ["../AGENTS.md"] },
      { ...single, editablePaths: ["REVIEW.md", "REVIEW.md"] },
    ]) {
      expect(ContextOptimization.safeParse(input).success).toBe(false);
    }
  });
});

const turn = (role: string) => ({ role, text: `${role} text` });

describe("BenchmarkTaskExecution", () => {
  const common = { prompt: "Update the docs.", withheld: ["README.md"], outcome: { kind: "files", paths: ["README.md"] } };

  const parses = (standIns: Array<object>) => BenchmarkTaskExecution.safeParse({ ...common, standIns }).success;

  test("takes stand-ins with unique command names and absolute module paths", () => {
    const standIn = { name: "gh", module: "/evals/dist/gh.js", config: { repository: "octo/widgets" } };
    expect(parses([standIn, { ...standIn, name: "deploy" }])).toBe(true);
    for (const standIns of [[standIn, standIn], [{ ...standIn, name: "bin/gh" }], [{ ...standIn, name: ".." }], [{ ...standIn, module: "dist/gh.js" }]]) {
      expect(parses(standIns)).toBe(false);
    }
  });

  test("takes seed turns that alternate from a user turn to an assistant turn, so the prompt is the next user turn", () => {
    expect(BenchmarkTaskExecution.safeParse({ ...common, seed: [turn("user"), turn("assistant")] }).success).toBe(true);
    for (const seed of [[turn("user"), turn("user")], [turn("assistant"), turn("user")], [turn("user"), turn("assistant"), turn("user")]]) {
      expect(BenchmarkTaskExecution.safeParse({ ...common, seed }).success).toBe(false);
    }
  });
});

describe("UpstreamRepository", () => {
  test("accepts only a public HTTPS URL, so a fetch cannot use the host's SSH keys or embedded credentials", () => {
    const refs = { "v1.0.0": "0".repeat(40) };
    expect(UpstreamRepository.safeParse({ url: "https://github.com/o/r.git", refs }).success).toBe(true);
    for (const url of ["ssh://git@github.com/o/r.git", "git://github.com/o/r.git", "file:///tmp/r", "https://user:token@github.com/o/r.git"]) {
      expect(UpstreamRepository.safeParse({ url, refs }).success).toBe(false);
    }
  });
});

describe("ModelSpec", () => {
  test("reads a provider, a model ID that may contain slashes and an optional variant", () => {
    expect(ModelSpec.parse("azure/gpt-6.2-sol")).toEqual({ providerID: "azure", id: "gpt-6.2-sol" });
    expect(ModelSpec.parse("openrouter/anthropic/opus#high")).toEqual({ providerID: "openrouter", id: "anthropic/opus", variant: "high" });
    for (const spec of ["azure", "/m", "azure/", "azure/m#", "azure#high/m"]) {
      expect(ModelSpec.safeParse(spec).success).toBe(false);
    }
  });
});

describe("Benchmark", () => {
  const fixture = { baseCommit: "a".repeat(40), changeCommit: "b".repeat(40), exclude: [], baseEdits: [] };
  const rubric = { task: "Grade it.", materials: "", checks: [{ id: "good", question: "Is it good?", required: true, kind: "recall" }], example: "" };
  const task = (outcome: object = { kind: "response" }, execution: object = {}) => ({ execution: { prompt: "Review.", withheld: [], outcome, ...execution }, judgment: rubric, target: 2 / 3 });
  const base = { problem: "Agents review without naming what to cut.", fixture, search: optimization(["REVIEW.md"]) };

  test("accepts tasks on the benchmark's fixture or their own, with a holdout and a search", () => {
    expect(Benchmark.safeParse({ ...base, holdout: ["c"], tasks: { a: task(), b: task(), c: task() } }).success).toBe(true);
    const { fixture: _, ...unfixed } = base;
    expect(Benchmark.safeParse({ ...unfixed, tasks: { a: task({ kind: "response" }, { fixture }) } }).success).toBe(true);
  });

  test("refuses a task without a fixture, an unknown holdout task, an editable outcome or withheld file, candidates and a harness", () => {
    const { fixture: _, ...unfixed } = base;
    for (const benchmark of [
      { ...unfixed, tasks: { a: task() } },
      { ...base, holdout: ["missing"], tasks: { a: task() } },
      { ...base, tasks: { a: task({ kind: "files", paths: ["REVIEW.md"] }) } },
      { ...base, tasks: { a: task({ kind: "response" }, { withheld: ["REVIEW.md"] }) } },
      { ...base, tasks: { a: task({ kind: "response" }, { candidates: {} }) } },
      { ...base, harness: { kind: "opencode", model: { providerID: "azure", id: "m" }, agent: "build" }, tasks: { a: task() } },
      { ...base, tasks: {} },
    ]) {
      expect(Benchmark.safeParse(benchmark).success).toBe(false);
    }
  });

  const calibrated = (calibration: Array<object>) => Benchmark.safeParse({ ...base, tasks: { a: { ...task(), calibration } } });

  test("refuses calibration cases the task's rubric cannot meet or that repeat an ID", () => {
    const submission = { files: {}, response: "Cut the intro." };
    expect(calibrated([{ id: "good", submission, expect: { kind: "pass" } }]).success).toBe(true);
    const unmet = calibrated([{ id: "precise", submission, expect: { kind: "fail-precision" } }]);
    expect(unmet.success || unmet.error.issues.map(({ path }) => path)).toEqual([["tasks", "a", "calibration", 0, "expect"]]);
    expect(calibrated([{ id: "good", submission, expect: { kind: "pass" } }, { id: "good", submission, expect: { kind: "fail" } }]).success).toBe(false);
  });
});
