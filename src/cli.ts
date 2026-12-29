#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { addAbortSignal } from "node:stream";
import { text } from "node:stream/consumers";
import { Command, CommanderError, Option } from "commander";
import { z } from "zod";
import manifest from "../package.json" with { type: "json" };
import type { ApiContext } from "./api.ts";
import { ApiRequest, CalibrateCommand, ExperimentCommand, ModelSpec, Nonblank, SkillRequest } from "./models.ts";
import type { DataSource, Model } from "./models.ts";

/** The flags of `evals pilot`, `evals compare` and `evals search`, as commander collects them. */
type ExperimentFlags = {
  budgetUsd: number;
  harness?: string;
  only?: Array<string>;
  split?: string;
  trials?: number;
  concurrency?: number;
  judge?: string;
  repo?: string;
  out?: string;
  resume?: string;
  candidate?: Array<string>;
};
type CalibrateFlags = { budgetUsd: number; only?: Array<string>; case?: Array<string>; concurrency?: number; judge?: string; repo?: string };
type ApiFlags = Pick<ApiRequest, "out" | "data">;

export type CliHandlers = {
  /** Runs `evals pilot`, `evals compare` or `evals search`, with the paths as given. */
  experiment(command: ExperimentCommand): Promise<void>;
  calibrate(command: CalibrateCommand): Promise<void>;
  sessionRunner(requestPath: string): Promise<void>;
  api(request: ApiRequest): Promise<void>;
  skill(request: SkillRequest): Promise<void>;
};

function parseCommand<T>(command: Command, schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    command.error(z.prettifyError(result.error));
  }
  return result.data;
}

/** A repeatable option's values so far, with `value` last. */
function collect(value: string, values: Array<string> = []): Array<string> {
  return [...values, value];
}

/** The judge `--judge` names, parsed into a model. */
function judgeModel(command: Command, spec: string | undefined): Model | undefined {
  return spec === undefined ? undefined : parseCommand(command, ModelSpec, spec);
}

/** The tasks `--only` or `--split` select, for {@link ExperimentCommand} to parse. */
function taskSelection({ only, split }: { only: Array<string> | undefined; split: string | undefined }): { kind: "all" } | { kind: "only"; ids: Array<string> } | { kind: "split"; split: string } {
  if (split !== undefined) {
    return { kind: "split", split };
  }
  return only === undefined ? { kind: "all" } : { kind: "only", ids: only };
}

/** `<name>=<path>` as a candidate's name and path; a value with no `=` has no path, which parsing then refuses. */
function candidateSource(value: string): { name: string; path: string } {
  const at = value.indexOf("=");
  return at === -1 ? { name: value, path: "" } : { name: value.slice(0, at), path: value.slice(at + 1) };
}

function dataSource(value: string): DataSource {
  if (value === "-") {
    return { kind: "stdin" };
  }
  return value.startsWith("@") ? { kind: "file", path: value.slice(1) } : { kind: "inline", text: value };
}

type Paths = { cwd(): string; home(): string };

export function createProgram(handlers: CliHandlers, paths: Paths = { cwd: () => process.cwd(), home: homedir }): Command {
  const program = new Command("evals")
    .description("Evaluate changes to agent context")
    .version(manifest.version, "-v, --version")
    .option("--config <file>", "read evals settings from this JSON file")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .exitOverride();
  addExperimentCommands(program, handlers);
  addCalibrateCommand(program, handlers);
  program.command("internal", { hidden: true })
    .command("session-runner")
    .argument("<request-path>")
    .action((requestPath: string, _flags: unknown, command: Command) => handlers.sessionRunner(parseCommand(command, Nonblank, requestPath)));
  addApiCommand(program, handlers);
  addSkillCommands(program, handlers, paths);
  return program;
}

/** The options every command that runs task sessions takes. */
function sessionOptions(command: Command): Command {
  return command
    .requiredOption("--budget-usd <amount>", "stop admitting work after recording this cost in USD", Number)
    .option("--harness <name>", "run sessions on this harness profile of the evals config")
    .option("--only <task>", "run only this task (repeatable)", collect)
    .option("--concurrency <count>", "maximum parallel sessions, and parallel judgments", Number)
    .option("--judge <model>", "judge and optimizer model, as <provider>/<model>[#<variant>]")
    .option("--repo <path>", "fixture worktree (default: Git root of the current directory)")
    .option("--out <dir>", "override the runs directory");
}

/** The options of the commands that run a baseline and maybe candidates, on top of {@link sessionOptions}. */
function comparisonOptions(command: Command): Command {
  return sessionOptions(command)
    .addOption(new Option("--split <split>", "run only the suite's search or holdout tasks").choices(["search", "holdout"]).conflicts("only"))
    .option("--trials <count>", "trials per variant", Number)
    .option("--resume <run-id>", "continue this run: skip its complete tasks and run only the trials it is missing");
}

/** The parsed command, from the flags commander collected for `name` on `suite`. */
function experimentCommand(command: Command, name: ExperimentCommand["command"], suite: string, flags: ExperimentFlags): ExperimentCommand {
  const { budgetUsd, only, split, judge, candidate, ...options } = flags;
  return parseCommand(command, ExperimentCommand, {
    ...options, command: name, suite, budgetUSD: budgetUsd, judge: judgeModel(command, judge), tasks: taskSelection({ only, split }),
    ...(candidate && { candidates: candidate.map(candidateSource) }),
  });
}

function addExperimentCommands(program: Command, handlers: CliHandlers): void {
  comparisonOptions(program.command("pilot").description("Run the baseline alone, three trials per task unless --trials says otherwise").argument("<suite>", "path to the suite module"))
    .action((suite: string, flags: ExperimentFlags, command: Command) => handlers.experiment(experimentCommand(command, "pilot", suite, flags)));
  comparisonOptions(program.command("compare").description("Compare the baseline with each candidate in blind, shuffled trials").argument("<suite>", "path to the suite module"))
    .requiredOption("--candidate <name=path>", "compare the context change in this .json, .patch or .diff file (repeatable)", collect)
    .action((suite: string, flags: ExperimentFlags, command: Command) => handlers.experiment(experimentCommand(command, "compare", suite, flags)));
  sessionOptions(program.command("search").description("Search for a context change on the suite's non-holdout tasks and write it as a candidate").argument("<suite>", "path to the suite module"))
    .action((suite: string, flags: ExperimentFlags, command: Command) => handlers.experiment(experimentCommand(command, "search", suite, flags)));
}

function addCalibrateCommand(program: Command, handlers: CliHandlers): void {
  program
    .command("calibrate")
    .description("Judge the suite's calibration cases and check each verdict is the one expected")
    .argument("<suite>", "path to the suite module")
    .requiredOption("--budget-usd <amount>", "stop admitting cases after recording this cost in USD", Number)
    .option("--only <task>", "judge only this task's cases (repeatable)", collect)
    .option("--case <id>", "judge only cases with this ID (repeatable)", collect)
    .option("--judge <model>", "judge model, as <provider>/<model>[#<variant>]")
    .option("--concurrency <count>", "maximum parallel judgments (default: 8)", Number)
    .option("--repo <path>", "fixture worktree (default: Git root of the current directory)")
    .action(async (suite: string, flags: CalibrateFlags, command: Command) => {
      const { budgetUsd, case: cases, judge, ...options } = flags;
      await handlers.calibrate(parseCommand(command, CalibrateCommand, { ...options, suite, budgetUSD: budgetUsd, cases, judge: judgeModel(command, judge) }));
    });
}

function addApiCommand(program: Command, handlers: CliHandlers): void {
  program.command("api")
    .description("Inspect saved runs or judge one case")
    .argument("<method>")
    .argument("<path>")
    .option("--out <dir>", "runs directory for inspection")
    .option("--data <json|@file|->", "send JSON from the command line, a file, or stdin", dataSource)
    .action((method: string, path: string, flags: ApiFlags, command: Command) =>
      handlers.api(parseCommand(command, ApiRequest, { ...flags, method: method.toUpperCase(), path })),
    );
}

function addSkillCommands(program: Command, handlers: CliHandlers, paths: Paths): void {
  const skills = program.command("skill").description("Inspect or install bundled agent skills");
  skills.command("list")
    .description("List bundled skills")
    .action(() => handlers.skill({ kind: "list" }));
  skills.command("show")
    .description("Print a skill file")
    .argument("<name>")
    .argument("[file]", "file within the skill", "SKILL.md")
    .action((name: string, file: string, _flags: unknown, command: Command) =>
      handlers.skill(parseCommand(command, SkillRequest, { kind: "show", name, file })),
    );
  skills.command("path")
    .description("Print the bundled skill directory")
    .argument("<name>")
    .action((name: string, _flags: unknown, command: Command) =>
      handlers.skill(parseCommand(command, SkillRequest, { kind: "path", name })),
    );
  skills.command("install")
    .description("Copy a bundled skill and its references")
    .argument("<name>")
    .addOption(new Option("--global", "install in ~/.agents/skills").conflicts("dir"))
    .option("--dir <path>", "install in this skills directory")
    .option("--force", "replace an existing installation")
    .action((name: string, flags: { global?: boolean; dir?: string; force?: boolean }, command: Command) => {
      const directory = flags.dir === undefined
        ? resolve(flags.global ? paths.home() : paths.cwd(), ".agents", "skills")
        : resolve(paths.cwd(), parseCommand(command, Nonblank, flags.dir));
      return handlers.skill(parseCommand(command, SkillRequest, { kind: "install", name, directory, force: flags.force ?? false }));
    });
}

/** Opens the user's OpenCode for calls to `model`, reading its config only when called. */
async function openUserModelCaller(model: Model) {
  const { userModelCaller } = await import("./harness.ts");
  return userModelCaller(process.env, homedir())(model);
}

/**
 * Opens the user's OpenCode for a run, for its judge and optimizer calls and any OpenCode sessions. Takes the credential
 * overrides out of the environment first, so no program started afterwards, agy included, inherits them.
 */
async function runAccessOpener() {
  const [credentials, { userRunAccess }] = await Promise.all([import("./credentials.ts"), import("./harness.ts")]);
  const overrides = credentials.takeCredentialOverrides(process.env);
  const resolveCredential = credentials.credentialResolver(overrides, credentials.hostCredentialSources(process.env, process.platform, homedir()));
  return userRunAccess(process.env, homedir(), resolveCredential);
}

/** Calls `interrupt` on the first SIGINT; the returned function stops listening. */
function onInterrupt(interrupt: () => void): () => void {
  process.once("SIGINT", interrupt);
  return () => {
    process.off("SIGINT", interrupt);
  };
}

if (import.meta.main) {
  const configOptions = (cwd: string) => ({ file: program.opts<{ config?: string }>().config, cwd, home: homedir(), env: process.env });
  const program = createProgram({
    async experiment(command) {
      const [{ run, processRunEffects }, { hostGit, repositoryRoot }, { linePrinter }, { loadConfig, resolveHarness, resolveJudge, resolveRunsDir }, { hostSessionEffects }] = await Promise.all([
        import("./run.ts"), import("./fixture.ts"), import("./print.ts"), import("./config.ts"), import("./harness.ts"),
      ]);
      // Taken before the repository lookup, so no git command inherits the credentials.
      const openRunAccess = await runAccessOpener();
      const cwd = process.cwd();
      const config = await loadConfig(configOptions(cwd));
      const harness = resolveHarness(config, command.harness);
      const judge = resolveJudge(config, command.judge);
      const repository = await repositoryRoot(resolve(cwd, command.repo ?? config.repo ?? "."), process.env);
      const git = hostGit(repository, process.env);
      const runsDir = await resolveRunsDir(config, cwd, command.out, async () => repository);
      const stdout = linePrinter(process.stdout);
      const effects = processRunEffects(await hostSessionEffects(process.env, homedir()), stdout.print, onInterrupt);
      const absolute = { ...command, suite: resolve(cwd, command.suite), ...(command.command === "compare" && { candidates: command.candidates.map(({ name, path }) => ({ name, path: resolve(cwd, path) })) }) };
      await run({ command: absolute, repository, git, runsDir, harness, judge }, openRunAccess, import.meta.filename, effects);
      await stdout.flushed();
    },
    async calibrate(command) {
      const [{ calibrate, processCalibrationEffects, suiteCalibration }, { hostGit, repositoryRoot }, { linePrinter }, { loadConfig, resolveJudge }, { loadSuite }] = await Promise.all([
        import("./calibration.ts"), import("./fixture.ts"), import("./print.ts"), import("./config.ts"), import("./suite.ts"),
      ]);
      const cwd = process.cwd();
      const config = await loadConfig(configOptions(cwd));
      const judge = resolveJudge(config, command.judge);
      const repository = await repositoryRoot(resolve(cwd, command.repo ?? config.repo ?? "."), process.env);
      const { suite } = await loadSuite(resolve(cwd, command.suite), hostGit(repository, process.env));
      const stdout = linePrinter(process.stdout);
      // OpenCode's config is read only once the suite and selection are valid.
      const result = await calibrate(suiteCalibration(suite, judge, command.only), command, openUserModelCaller, { print: stdout.print, ...processCalibrationEffects(onInterrupt) });
      await stdout.flushed();
      if (!result.calibrated) {
        process.exitCode = 1;
      }
    },
    async sessionRunner(requestPath) {
      const { runSessionRequest } = await import("./harness.ts");
      await runSessionRequest(requestPath, process.env);
    },
    async api(options) {
      const [{ api }, { repositoryRoot }, { linePrinter }, { pino }] = await Promise.all([
        import("./api.ts"), import("./fixture.ts"), import("./print.ts"), import("pino"),
      ]);
      const cwd = process.cwd();
      const context: ApiContext = {
        cwd,
        // Resolved only for routes that read runs, so documentation, judging and calibration work outside a Git checkout.
        async runsDir(out) {
          const { loadConfig, resolveRunsDir } = await import("./config.ts");
          const config = await loadConfig(configOptions(cwd));
          return resolveRunsDir(config, cwd, out, () => repositoryRoot(config.repo ?? cwd, process.env));
        },
        readDataFile: (file, signal) => readFile(file, { encoding: "utf8", signal }),
        readStdin: (signal) => text(addAbortSignal(signal, process.stdin)),
        openModelCaller: openUserModelCaller,
        progress: pino.destination(2),
      };
      const stdout = linePrinter(process.stdout);
      const stop = new AbortController();
      using interrupts = new DisposableStack();
      interrupts.defer(onInterrupt(() => stop.abort()));
      stdout.print(JSON.stringify(await api(options, stop.signal, context)));
      await stdout.flushed();
    },
    async skill(request) {
      const [{ skill }, { linePrinter }] = await Promise.all([import("./skill.ts"), import("./print.ts")]);
      const stdout = linePrinter(process.stdout);
      stdout.write(await skill(request));
      await stdout.flushed();
    },
  });
  try {
    await program.parseAsync();
  } catch (error) {
    if (error instanceof CommanderError) {
      process.exitCode = error.exitCode;
    } else {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  }
}
