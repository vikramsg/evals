#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { addAbortSignal } from "node:stream";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { Command, CommanderError, Option } from "commander";
import { z } from "zod";
import manifest from "../package.json" with { type: "json" };
import type { ApiContext, ApiOutput } from "./api/index.ts";
import { ApiRequest, CalibrateBody, CalibrationResult, CandidateSpec, CompareBody, ModelSpec, Nonblank, PilotBody, ResumeBody, RunId, SearchBody, SkillDocument, SkillInstallBody, SkillInstallResult, SkillSummary } from "./models.ts";
import type { ApiMethod, DataSource, Model } from "./models.ts";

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

/** Where a run's result lines go: stdout for the run commands, stderr for `evals api`, whose stdout is one JSON document. */
type ResultStream = "stdout" | "stderr";

export type CliHandlers = {
  /** Sends `request` to the API and returns its reply; a run's result lines go to `results` as it runs. */
  api(request: ApiRequest, results: ResultStream): Promise<ApiOutput>;
  sessionRunner(requestPath: string): Promise<void>;
};

/** The process the commands run in: their directories, their stdout, written once it has flushed, and their exit code. */
export type CliHost = { cwd(): string; home(): string; write(text: string): Promise<void>; setExitCode(code: number): void };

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

/** The tasks `--only` or `--split` select. */
function taskSelection({ only, split }: { only: Array<string> | undefined; split: string | undefined }): { kind: "all" } | { kind: "only"; ids: Array<string> } | { kind: "split"; split: string } {
  if (split !== undefined) {
    return { kind: "split", split };
  }
  return only === undefined ? { kind: "all" } : { kind: "only", ids: only };
}

function dataSource(value: string): DataSource {
  if (value === "-") {
    return { kind: "stdin" };
  }
  return value.startsWith("@") ? { kind: "file", path: value.slice(1) } : { kind: "inline", text: value };
}

/** Sends `body`, already parsed with its route's body schema, as the JSON body of a request to `path`. */
function send(handlers: CliHandlers, request: { method: ApiMethod; path: string; out?: string | undefined; body?: unknown }, results: ResultStream): Promise<ApiOutput> {
  const { method, path, out, body } = request;
  return handlers.api({ method, path, ...(out !== undefined && { out }), ...(body !== undefined && { data: { kind: "inline", text: JSON.stringify(body) } }) }, results);
}

export function createProgram(handlers: CliHandlers, host: CliHost): Command {
  const program = new Command("evals")
    .description("Evaluate changes to agent context")
    .version(manifest.version, "-v, --version")
    .option("--config <file>", "read evals settings from this JSON file")
    .showHelpAfterError()
    .allowExcessArguments(false)
    .exitOverride();
  addExperimentCommands(program, handlers);
  addCalibrateCommand(program, handlers, host);
  program.command("internal", { hidden: true })
    .command("session-runner")
    .argument("<request-path>")
    .action((requestPath: string, _flags: unknown, command: Command) => handlers.sessionRunner(parseCommand(command, Nonblank, requestPath)));
  addApiCommand(program, handlers, host);
  addSkillCommands(program, handlers, host);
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
    .addOption(new Option("--split <split>", "run only the benchmark's search or holdout tasks").choices(["search", "holdout"]).conflicts("only"))
    .option("--trials <count>", "trials per variant", Number)
    .option("--resume <run-id>", "continue this run: skip its complete tasks and run only the trials it is missing");
}

/** The fields of a run body every run command's flags give. */
function sessionFields(command: Command, benchmark: string, { budgetUsd, harness, concurrency, judge, repo }: ExperimentFlags) {
  return { benchmark, budgetUSD: budgetUsd, harness, concurrency, judge: judgeModel(command, judge), repo };
}

/** Sends a pilot or comparison, or continues the run `--resume` names. */
async function comparison(handlers: CliHandlers, command: Command, name: "pilot" | "compare", { benchmark, flags }: { benchmark: string; flags: ExperimentFlags }): Promise<void> {
  const fields = {
    ...sessionFields(command, benchmark, flags), tasks: taskSelection({ only: flags.only, split: flags.split }), trials: flags.trials,
    ...(flags.candidate && { candidates: flags.candidate.map((spec) => parseCommand(command, CandidateSpec, spec)) }),
  };
  if (flags.resume !== undefined) {
    const id = parseCommand(command, RunId, flags.resume);
    await send(handlers, { method: "POST", path: `/api/runs/${id}/resume`, out: flags.out, body: parseCommand(command, ResumeBody, { ...fields, command: name }) }, "stdout");
    return;
  }
  const body = name === "compare" ? parseCommand(command, CompareBody, fields) : parseCommand(command, PilotBody, fields);
  await send(handlers, { method: "POST", path: `/api/runs/${name}`, out: flags.out, body }, "stdout");
}

function addExperimentCommands(program: Command, handlers: CliHandlers): void {
  comparisonOptions(program.command("pilot").description("Run the baseline alone, three trials per task unless --trials says otherwise").argument("<benchmark>", "path to the benchmark module"))
    .action((benchmark: string, flags: ExperimentFlags, command: Command) => comparison(handlers, command, "pilot", { benchmark, flags }));
  comparisonOptions(program.command("compare").description("Compare the baseline with each candidate in blind, shuffled trials").argument("<benchmark>", "path to the benchmark module"))
    .requiredOption("--candidate <name=path>", "compare the context change in this .json, .patch or .diff file (repeatable)", collect)
    .action((benchmark: string, flags: ExperimentFlags, command: Command) => comparison(handlers, command, "compare", { benchmark, flags }));
  sessionOptions(program.command("search").description("Search for a context change on the benchmark's non-holdout tasks and write it as a candidate").argument("<benchmark>", "path to the benchmark module"))
    .action(async (benchmark: string, flags: ExperimentFlags, command: Command) => {
      const body = parseCommand(command, SearchBody, { ...sessionFields(command, benchmark, flags), tasks: taskSelection({ only: flags.only, split: flags.split }) });
      await send(handlers, { method: "POST", path: "/api/runs/search", out: flags.out, body }, "stdout");
    });
}

function addCalibrateCommand(program: Command, handlers: CliHandlers, host: CliHost): void {
  program
    .command("calibrate")
    .description("Judge the benchmark's calibration cases and check each verdict is the one expected")
    .argument("<benchmark>", "path to the benchmark module")
    .requiredOption("--budget-usd <amount>", "stop admitting cases after recording this cost in USD", Number)
    .option("--only <task>", "judge only this task's cases (repeatable)", collect)
    .option("--case <id>", "judge only cases with this ID (repeatable)", collect)
    .option("--judge <model>", "judge model, as <provider>/<model>[#<variant>]")
    .option("--concurrency <count>", "maximum parallel judgments (default: 8)", Number)
    .option("--repo <path>", "fixture worktree (default: Git root of the current directory)")
    .action(async (benchmark: string, flags: CalibrateFlags, command: Command) => {
      const { budgetUsd, case: cases, judge, ...options } = flags;
      const body = parseCommand(command, CalibrateBody, { ...options, kind: "benchmark", benchmark, budgetUSD: budgetUsd, cases, judge: judgeModel(command, judge) });
      const result = CalibrationResult.parse(await send(handlers, { method: "POST", path: "/api/calibrate", body }, "stdout"));
      await host.write(`${JSON.stringify(result)}\n`);
      if (!result.calibrated) {
        host.setExitCode(1);
      }
    });
}

function addApiCommand(program: Command, handlers: CliHandlers, host: CliHost): void {
  program.command("api")
    .description("Call any evals action by its API route; GET /api/doc lists them")
    .argument("<method>")
    .argument("<path>")
    .option("--out <dir>", "runs directory, for the /api/runs routes")
    .option("--data <json|@file|->", "send JSON from the command line, a file, or stdin", dataSource)
    .action(async (method: string, path: string, flags: ApiFlags, command: Command) => {
      const reply = await handlers.api(parseCommand(command, ApiRequest, { ...flags, method: method.toUpperCase(), path }), "stderr");
      await host.write(`${JSON.stringify(reply)}\n`);
    });
}

/** The API path of the bundled skill `name`, with `file` as its query when given. */
function skillPath(command: Command, name: string, file?: string): string {
  const path = `/api/skills/${encodeURIComponent(parseCommand(command, Nonblank, name))}`;
  return file === undefined ? path : `${path}?${new URLSearchParams({ file })}`;
}

function addSkillCommands(program: Command, handlers: CliHandlers, host: CliHost): void {
  const skills = program.command("skill").description("Inspect or install bundled agent skills");
  skills.command("list")
    .description("List bundled skills")
    .action(async () => {
      const listed = z.array(SkillSummary).parse(await send(handlers, { method: "GET", path: "/api/skills" }, "stderr"));
      await host.write(listed.map(({ name }) => `${name}\n`).join(""));
    });
  skills.command("show")
    .description("Print a skill file")
    .argument("<name>")
    .argument("[file]", "file within the skill", "SKILL.md")
    .action(async (name: string, file: string, _flags: unknown, command: Command) => {
      await host.write(SkillDocument.parse(await send(handlers, { method: "GET", path: skillPath(command, name, file) }, "stderr")).content);
    });
  skills.command("path")
    .description("Print the bundled skill directory")
    .argument("<name>")
    .action(async (name: string, _flags: unknown, command: Command) => {
      await host.write(`${SkillDocument.parse(await send(handlers, { method: "GET", path: skillPath(command, name) }, "stderr")).path}\n`);
    });
  skills.command("install")
    .description("Copy a bundled skill and its references")
    .argument("<name>")
    .addOption(new Option("--global", "install in ~/.agents/skills").conflicts("dir"))
    .option("--dir <path>", "install in this skills directory")
    .option("--force", "replace an existing installation")
    .action(async (name: string, flags: { global?: boolean; dir?: string; force?: boolean }, command: Command) => {
      const directory = flags.dir === undefined
        ? resolve(flags.global ? host.home() : host.cwd(), ".agents", "skills")
        : resolve(host.cwd(), parseCommand(command, Nonblank, flags.dir));
      const body = parseCommand(command, SkillInstallBody, { directory, force: flags.force ?? false });
      const installed = SkillInstallResult.parse(await send(handlers, { method: "POST", path: `${skillPath(command, name)}/install`, body }, "stderr"));
      await host.write(`${installed.destination}\n`);
    });
}

/** Opens the user's OpenCode for calls to `model`, reading its config only when called. */
async function openUserModelCaller(model: Model) {
  const { userModelCaller } = await import("./harness/index.ts");
  return userModelCaller(process.env, homedir())(model);
}

/** Calls `interrupt` on the first SIGINT; the returned function stops listening. */
function onInterrupt(interrupt: () => void): () => void {
  process.once("SIGINT", interrupt);
  return () => {
    process.off("SIGINT", interrupt);
  };
}

/** This process as the API's host, reading the evals config from `configFile` if given and printing a run's result lines with `print`. */
async function hostContext(configFile: string | undefined, print: (line: string) => void): Promise<ApiContext> {
  const [{ hostGit, repositoryRoot }, { loadConfig }, { pino }] = await Promise.all([import("./benchmark/fixture.ts"), import("./config.ts"), import("pino")]);
  const cwd = process.cwd();
  return {
    cwd,
    readDataFile: (file, signal) => readFile(file, { encoding: "utf8", signal }),
    readStdin: (signal) => text(addAbortSignal(signal, process.stdin)),
    loadConfig: () => loadConfig({ file: configFile, cwd, home: homedir(), env: process.env }),
    repositoryRoot: (path) => repositoryRoot(path, process.env),
    git: (repository) => hostGit(repository, process.env),
    openModelCaller: openUserModelCaller,
    async openRunAccess() {
      const { userRunAccess } = await import("./harness/index.ts");
      return userRunAccess(process.env, homedir());
    },
    async runEffects() {
      const [{ processRunEffects }, { hostSessionEffects }] = await Promise.all([import("./runs/index.ts"), import("./harness/index.ts")]);
      return processRunEffects(await hostSessionEffects(process.env, homedir()), print);
    },
    entrypoint: import.meta.filename,
    progress: pino.destination(2),
    skillsRoot: fileURLToPath(new URL("../skills/", import.meta.url)),
  };
}

/** Writes `text` to stdout and waits for it to flush. The printer loads here, so the sandboxed session runner never reads its module. */
async function writeStdout(text: string): Promise<void> {
  const { linePrinter } = await import("./print.ts");
  const stdout = linePrinter(process.stdout);
  stdout.write(text);
  await stdout.flushed();
}

if (import.meta.main) {
  const program = createProgram({
    async api(request, results) {
      const [{ api }, { linePrinter }] = await Promise.all([import("./api/index.ts"), import("./print.ts")]);
      const printer = linePrinter(results === "stdout" ? process.stdout : process.stderr);
      const context = await hostContext(program.opts<{ config?: string }>().config, printer.print);
      const stop = new AbortController();
      using interrupts = new DisposableStack();
      interrupts.defer(onInterrupt(() => stop.abort()));
      try {
        return await api(request, stop.signal, context);
      } finally {
        await printer.flushed();
      }
    },
    async sessionRunner(requestPath) {
      const { runSessionRequest } = await import("./harness/index.ts");
      await runSessionRequest(requestPath, process.env);
    },
  }, {
    cwd: () => process.cwd(),
    home: homedir,
    write: writeStdout,
    setExitCode: (code) => {
      process.exitCode = code;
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
