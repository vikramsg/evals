import { join } from "node:path";
import { expect, test } from "vitest";
import { loadConfig, resolveHarness, resolveJudge, resolveRunsDir } from "../src/config.ts";

const cwd = "/caller";
const home = "/home/evals";

async function unexpectedGit(): Promise<never> {
  throw new Error("unexpected Git lookup");
}

test("anchors config file settings beside the explicitly selected file", async () => {
  const reads: Array<string> = [];
  const config = await loadConfig({ cwd, home, file: "settings/config.json", env: { EVALS_CONFIG: "other.json" } }, async (file) => {
    reads.push(file);
    return JSON.stringify({ repo: "../worktree", runsDir: "results" });
  });
  expect(reads).toEqual([join(cwd, "settings/config.json")]);
  expect(config).toEqual({ repo: join(cwd, "worktree"), runsDir: join(cwd, "settings/results") });
});

test("an explicit config file takes precedence over a blank EVALS_CONFIG", async () => {
  const config = await loadConfig({ cwd, home, file: "config.json", env: { EVALS_CONFIG: "" } }, async (file) => {
    expect(file).toBe(join(cwd, "config.json"));
    return '{"runsDir":"results"}';
  });
  expect(config.runsDir).toBe(join(cwd, "results"));
});

test("rejects a blank EVALS_CONFIG when no file is selected explicitly", async () => {
  await expect(loadConfig({ cwd, home, env: { EVALS_CONFIG: "" } })).rejects.toThrow(/EVALS_CONFIG/);
});

test.each([
  { xdg: "/xdg", file: "/xdg/evals/config.json" },
  { xdg: "relative", file: `${home}/.config/evals/config.json` },
])("reads the default config at $file", async ({ xdg, file }) => {
  const reads: Array<string> = [];
  await loadConfig({ cwd, home, env: { XDG_CONFIG_HOME: xdg } }, async (path) => {
    reads.push(path);
    return "{}";
  });
  expect(reads).toEqual([file]);
});

test("applies overrides by setting, with caller-relative environment and CLI paths", async () => {
  const config = await loadConfig({ cwd, home, env: { EVALS_CONFIG: "settings/my.json", EVALS_RUNS_DIR: "env-runs" } }, async (file) => {
    expect(file).toBe(join(cwd, "settings/my.json"));
    return '{"repo":"checkout","runsDir":"file-runs"}';
  });
  expect(config).toEqual({ repo: join(cwd, "settings/checkout"), runsDir: join(cwd, "env-runs") });
  expect(await resolveRunsDir(config, cwd, undefined, unexpectedGit)).toBe(join(cwd, "env-runs"));
  expect(await resolveRunsDir(config, cwd, "cli-runs", unexpectedGit)).toBe(join(cwd, "cli-runs"));
});

test("a missing default file leaves the worktree fallback in place", async () => {
  const config = await loadConfig({ cwd, home, env: {} }, async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); });
  expect(await resolveRunsDir(config, cwd, undefined, async () => join(cwd, "worktree"))).toBe(join(cwd, "worktree/.evals/runs"));
});

test.each(["ENOENT", "EACCES"])("an explicit file that fails with %s is reported", async (code) => {
  await expect(loadConfig({ cwd, home, file: "bad.json", env: {} }, async () => { throw Object.assign(new Error(code), { code }); }))
    .rejects.toThrow(/cannot read evals config .*bad\.json/);
});

test.each(["[]}", '{"unexpected":true}', '{"runsDir":42}', '{"harnesses":{"a":{"kind":"agy","model":"m"}},"defaultHarness":"b"}'])("reports invalid file data even if an override is present: %s", async (raw) => {
  await expect(loadConfig({ cwd, home, file: "bad.json", env: { EVALS_RUNS_DIR: "env" } }, async () => raw))
    .rejects.toThrow(/invalid evals config .*bad\.json/);
});

const opencode = { kind: "opencode" as const, model: { providerID: "claude-agent", id: "opus" }, agent: "build" };
const agy = { kind: "agy" as const, model: "gemini-4-neon-high" };

test("passes the judge model and harness profiles through, with the file's locations anchored beside it", async () => {
  const settings = { model: { providerID: "azure", id: "gpt" }, harnesses: { claude: opencode, agy }, defaultHarness: "agy" };
  const config = await loadConfig({ cwd, home, file: "config.json", env: {} }, async () => JSON.stringify({ ...settings, runsDir: "runs" }));
  expect(config).toEqual({ ...settings, runsDir: join(cwd, "runs") });
});

test.each([
  { name: "agy", config: { harnesses: { agy, claude: opencode } }, chosen: "agy", profile: agy },
  { name: undefined, config: { harnesses: { agy, claude: opencode }, defaultHarness: "agy" }, chosen: "agy", profile: agy },
  { name: undefined, config: { harnesses: { agy, opencode, claude: opencode } }, chosen: "opencode", profile: opencode },
  { name: undefined, config: { harnesses: { agy, claude: opencode } }, chosen: "claude", profile: opencode },
])("resolves the harness $chosen from --harness $name or the config", ({ name, config, chosen, profile }) => {
  expect(resolveHarness(config, name)).toEqual({ name: chosen, profile });
});

test("refuses an unknown harness, and no harness when none resolves", () => {
  expect(() => resolveHarness({ harnesses: { agy } }, "opencode")).toThrow(/no harness opencode in the evals config; it has agy/);
  expect(() => resolveHarness({ harnesses: { agy } })).toThrow(/add `harnesses` to the evals config.*--harness/);
  expect(() => resolveHarness({ harnesses: { a: opencode, b: opencode } })).toThrow(/--harness/);
  expect(() => resolveHarness({})).toThrow(/--harness/);
});

test("takes the judge from --judge over the config, and refuses no judge at all", () => {
  const judge = { providerID: "azure", id: "gpt", variant: "high" };
  expect(resolveJudge({ model: { providerID: "azure", id: "other" } }, judge)).toBe(judge);
  expect(resolveJudge({ model: judge })).toBe(judge);
  expect(() => resolveJudge({})).toThrow(/set `model` in the evals config or pass --judge/);
});
