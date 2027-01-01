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
import { ApiRequest, CalibrationSelection, Nonblank, RunSelection, SkillRequest } from "./models.ts";
import type { DataSource, Model } from "./models.ts";

/** What `evals run` parsed: the run's options, with the `--repo` and `--out` paths as given instead of resolved. */
const RunCommand = RunSelection.extend({ repo: Nonblank.optional(), out: Nonblank.optional() });
export type RunCommand = z.infer<typeof RunCommand>;
type RunFlags = Omit<RunCommand, "definition" | "budgetUSD" | "candidates"> & {
  budgetUsd: number;
  baselineOnly?: boolean;
  candidate?: Array<string>;
};
type CalibrateFlags = Omit<CalibrationSelection, "file" | "budgetUSD" | "cases"> & { budgetUsd: number; case?: Array<string> };
type ApiFlags = Pick<ApiRequest, "out" | "data">;

export type CliHandlers = {
  run(command: RunCommand): Promise<void>;
  calibrate(selection: CalibrationSelection): Promise<void>;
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
  addRunCommand(program, handlers);
  addCalibrateCommand(program, handlers);
  program.command("internal", { hidden: true })
    .command("session-runner")
    .argument("<request-path>")
    .action((requestPath: string, _flags: unknown, command: Command) => handlers.sessionRunner(parseCommand(command, Nonblank, requestPath)));
  addApiCommand(program, handlers);
  addSkillCommands(program, handlers, paths);
  return program;
}

function addRunCommand(program: Command, handlers: CliHandlers): void {
  program
    .command("run")
    .description("Run an experiment and write its artifacts")
    .argument("<definition>", "path to the experiment definition")
    .requiredOption("--budget-usd <amount>", "stop admitting work after recording this cost in USD", Number)
    .option("--only <task>", "run only this task")
    .option("--trials <count>", "trials per variant", Number)
    .option("--candidate <name>", "compare this candidate (repeatable)", (value, names: Array<string> = []) => [...names, value])
    .addOption(new Option("--baseline-only", "run no candidates").conflicts("candidate"))
    .option("--concurrency <count>", "maximum parallel sessions, and parallel judgments", Number)
    .option("--repo <path>", "fixture worktree (default: Git root of the current directory)")
    .option("--out <dir>", "override the runs directory")
    .action(async (definition: string, flags: RunFlags, command: Command) => {
      const { candidate, baselineOnly, budgetUsd, ...options } = flags;
      await handlers.run(parseCommand(command, RunCommand, {
        ...options, definition, budgetUSD: budgetUsd,
        candidates: baselineOnly ? { kind: "baseline-only" } : candidate ? { kind: "named", names: candidate } : { kind: "all" },
      }));
    });
}

function addCalibrateCommand(program: Command, handlers: CliHandlers): void {
  program
    .command("calibrate")
    .description("Judge known submissions and check each verdict is the one expected")
    .argument("<file>", "path to the calibration JSON file")
    .requiredOption("--budget-usd <amount>", "stop admitting cases after recording this cost in USD", Number)
    .option("--only <task>", "judge only this task's cases")
    .option("--case <id>", "judge only cases with this ID (repeatable)", (value, ids: Array<string> = []) => [...ids, value])
    .option("--concurrency <count>", "maximum parallel judgments", Number)
    .action(async (file: string, flags: CalibrateFlags, command: Command) => {
      const { budgetUsd, case: cases, ...options } = flags;
      await handlers.calibrate(parseCommand(command, CalibrationSelection, { ...options, file, budgetUSD: budgetUsd, cases }));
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
    async run({ repo, out, ...options }) {
      const [{ run, processRunEffects }, { hostGit, repositoryRoot }, { linePrinter }, { loadConfig, resolveRunsDir }, { hostSessionEffects }] = await Promise.all([
        import("./run.ts"), import("./fixture.ts"), import("./print.ts"), import("./config.ts"), import("./harness.ts"),
      ]);
      // Taken before the repository lookup, so no git command inherits the credentials.
      const openRunAccess = await runAccessOpener();
      const cwd = process.cwd();
      const config = await loadConfig(configOptions(cwd));
      const repository = await repositoryRoot(resolve(cwd, repo ?? config.repo ?? "."), process.env);
      const git = hostGit(repository, process.env);
      const runsDir = await resolveRunsDir(config, cwd, out, async () => repository);
      const stdout = linePrinter(process.stdout);
      const effects = processRunEffects(await hostSessionEffects(process.env, homedir()), stdout.print, onInterrupt);
      await run({ ...options, definition: resolve(cwd, options.definition), repository, git, runsDir }, openRunAccess, import.meta.filename, effects);
      await stdout.flushed();
    },
    async calibrate(selection) {
      const [{ calibrate, processCalibrationEffects }, { linePrinter }] = await Promise.all([import("./calibration.ts"), import("./print.ts")]);
      const stdout = linePrinter(process.stdout);
      // OpenCode's config is read only once the file and selection are valid.
      const result = await calibrate({ ...selection, file: resolve(process.cwd(), selection.file) }, openUserModelCaller, stdout.print, processCalibrationEffects(onInterrupt));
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
