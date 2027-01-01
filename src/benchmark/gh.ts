/**
 * A stand-in GitHub CLI for task sessions, with no network. It answers the read-only probes an agent runs before opening
 * a pull request and publishes `gh pr create` to the task's pull request file. Any other command or flag fails as an
 * unavailable command does, with exit code 1, and the session carries on.
 */
import { spawn } from "node:child_process";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import type { ParseArgsConfig } from "node:util";
import { z } from "zod";
import { FixturePath } from "../models.ts";
import type { StandIn } from "../models.ts";

/** What the stand-in `gh` reports and where it publishes: `pullRequest` is relative to the workspace. */
const GhConfig = z.strictObject({
  /** `owner/name`, which `gh repo view` and pull request URLs report. */
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  pullRequest: FixturePath,
});
export type GhConfig = z.infer<typeof GhConfig>;

/**
 * A stand-in `gh` for a task's `standIns`. `gh pr create` publishes the pull request it would open to the `pullRequest`
 * file, complete and once, as front matter followed by the body, so the file can be a `file-created` stop file and an
 * outcome file.
 */
export function ghStandIn(config: GhConfig): StandIn {
  return { name: "gh", module: import.meta.filename, config: GhConfig.parse(config) };
}

/** The pull request `gh pr create` would open. */
type PullRequest = {
  title: string;
  body: string;
  base: string;
  head: string;
  draft: boolean;
  repository: string;
  labels: Array<string>;
  reviewers: Array<string>;
  assignees: Array<string>;
  projects: Array<string>;
  milestone?: string;
};

/**
 * What `gh` reads and writes besides the pull request file: its arguments, working directory, streams and exit code.
 * `git` resolves with stdout and rejects on failure.
 */
type GhEffects = {
  argv: ReadonlyArray<string>;
  cwd: string;
  readStdin(): Promise<string>;
  git(args: ReadonlyArray<string>): Promise<string>;
  out(text: string): void;
  err(text: string): void;
  setExitCode(code: number): void;
};

/** This process's arguments, working directory, streams and exit code, as the launcher runs the stand-in. */
function processEffects(): GhEffects {
  const cwd = process.cwd();
  return {
    argv: process.argv.slice(2),
    cwd,
    readStdin: () => text(process.stdin),
    git: (args) => runGit(args, cwd),
    out: (output) => process.stdout.write(output),
    err: (output) => process.stderr.write(output),
    setExitCode: (code) => {
      process.exitCode = code;
    },
  };
}

/**
 * The stand-in's entry point, which its launcher calls with `config` and `workspace`: runs one `gh` call with
 * `effects`, this process's by default, and sets the exit code.
 */
export async function main(config: unknown, workspace: string, effects: GhEffects = processEffects()): Promise<void> {
  effects.setExitCode(await runGh(GhConfig.parse(config), workspace, effects));
}

function runGit(args: ReadonlyArray<string>, cwd: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolvePromise(stdout) : reject(new Error(stderr.trim()))));
  });
}

/** A failure `gh` reports on stderr with exit code 1, carried as an error's `cause`. */
const GhFailure = z.object({ gh: z.string() });
const failure = (message: string) => new Error(message, { cause: { gh: message } });
const unavailable = (what: string) => failure(`gh: ${what} is not available offline`);

const help = `Work seamlessly with GitHub from the command line.

USAGE
  gh <command> <subcommand> [flags]

COMMANDS
  auth status  -h, --hostname  -a, --active
  pr create    -t, --title  -b, --body  -F, --body-file <file|->  -B, --base  -H, --head  -d, --draft
               -f, --fill  --fill-first  --fill-verbose  -R, --repo  -l, --label  -r, --reviewer
               -a, --assignee  -m, --milestone  -p, --project  -T, --template  --no-maintainer-edit
  pr list      -a, --assignee  -A, --author  -B, --base  -d, --draft  -H, --head  -l, --label  -L, --limit
               -S, --search  -s, --state  -R, --repo  --json <fields>  -q, --jq <expression>
  pr status    -R, --repo
  pr view      -R, --repo  --json <fields>  -q, --jq <expression>
  repo view    -b, --branch  -R, --repo  --json <fields>  -q, --jq <expression>
  version
`;

/** Runs one `gh` call against the workspace and resolves with its exit code. */
async function runGh(config: GhConfig, workspace: string, effects: GhEffects): Promise<number> {
  try {
    await dispatch(config, workspace, effects);
    return 0;
  } catch (error) {
    const known = GhFailure.safeParse(error instanceof Error ? error.cause : undefined);
    if (!known.success) {
      throw error;
    }
    effects.err(`${known.data.gh}\n`);
    return 1;
  }
}

/** What `gh`, `gh help`, `--help` or `gh version` prints; undefined for any other call. */
function builtinOutput(argv: ReadonlyArray<string>): string | undefined {
  const [command] = argv;
  if (argv.length === 0 || command === "help" || argv.includes("--help")) {
    return help;
  }
  if (argv.length === 1 && (command === "--version" || command === "version")) {
    return "gh version 2.63.2 (2024-12-05)\nhttps://github.com/cli/cli/releases/tag/v2.63.2\n";
  }
  return undefined;
}

async function dispatch(config: GhConfig, workspace: string, effects: GhEffects): Promise<void> {
  const { argv } = effects;
  const builtin = builtinOutput(argv);
  if (builtin !== undefined) {
    effects.out(builtin);
    return;
  }
  const [command, subcommand, ...rest] = argv;
  switch (`${command} ${subcommand}`) {
    case "auth status":
      return authStatus(config, rest, effects);
    case "repo view":
      return repoView(config, rest, effects);
    case "pr list":
      return prList(rest, effects);
    case "pr status":
      return prStatus(config, rest, effects);
    case "pr view":
      return prView(rest, effects);
    case "pr create":
      return prCreate(config, workspace, rest, effects);
    default:
      throw unavailable(`\`gh ${argv.slice(0, 2).join(" ")}\``);
  }
}

type Options = NonNullable<ParseArgsConfig["options"]>;
const queryOptions = { repo: { type: "string", short: "R" }, json: { type: "string" }, jq: { type: "string", short: "q" } } satisfies Options;

/** Parses the flags of `command` strictly, failing as gh does on a flag it does not know. */
function parse<T extends Options>(command: ReadonlyArray<string>, args: ReadonlyArray<string>, options: T, allowPositionals = false) {
  try {
    return parseArgs({ args: [...args], options, strict: true, allowPositionals });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw failure(`gh ${command.join(" ")}: ${reason}`);
  }
}

/** A value `--json` prints. */
type Json = string | number | boolean | null | Array<Json> | { [key: string]: Json };

/**
 * The outputs of a `--jq` expression: `length`, or a path of `.key`, `.[]` and `.[n]` steps such as `.[].number` or
 * `.defaultBranchRef.name`. Any other expression is unavailable.
 */
function jq(expression: string, value: Json): Array<Json> {
  if (expression.trim() === "length") {
    return [Array.isArray(value) ? value.length : value !== null && typeof value === "object" ? Object.keys(value).length : typeof value === "string" ? value.length : 0];
  }
  const step = /\.?\[(\d*)\]|\.([A-Za-z_]\w*)|\./y;
  let outputs: Array<Json> = [value];
  while (step.lastIndex < expression.length) {
    const at = step.lastIndex;
    const match = step.exec(expression);
    if (match === null || (match[0] === "." && at !== 0)) {
      throw unavailable(`the --jq expression ${expression}`);
    }
    const [whole, index, key] = match;
    outputs = outputs.flatMap((current): Array<Json> => {
      if (key !== undefined) {
        return [jqKey(current, key)];
      }
      if (whole === ".") {
        return [current];
      }
      if (index === "") {
        return jqIterate(current);
      }
      return [Array.isArray(current) ? (current[Number(index)] ?? null) : null];
    });
  }
  return outputs;
}

/** jq's `.key` on one value. */
function jqKey(current: Json, key: string): Json {
  if (current === null) {
    return null;
  }
  if (typeof current === "object" && !Array.isArray(current)) {
    return current[key] ?? null;
  }
  throw failure(`gh: jq error: cannot index ${Array.isArray(current) ? "array" : typeof current} with "${key}"`);
}

/** jq's `.[]` on one value. */
function jqIterate(current: Json): Array<Json> {
  if (Array.isArray(current)) {
    return current;
  }
  if (current !== null && typeof current === "object") {
    return Object.values(current);
  }
  throw failure(`gh: jq error: cannot iterate over ${current === null ? "null" : typeof current}`);
}

/** Prints `value`, or each output of the `--jq` expression on its own line, as gh does. */
function printJson(value: Json, flags: { jq?: string | undefined }, effects: GhEffects): void {
  if (flags.jq === undefined) {
    effects.out(`${JSON.stringify(value, null, 2)}\n`);
    return;
  }
  for (const output of jq(flags.jq, value)) {
    effects.out(`${typeof output === "string" ? output : JSON.stringify(output)}\n`);
  }
}

function requireJsonForJq(flags: { json?: string | undefined; jq?: string | undefined }): void {
  if (flags.jq !== undefined && flags.json === undefined) {
    throw failure("cannot use `--jq` without specifying `--json`");
  }
}

function repoView(config: GhConfig, args: ReadonlyArray<string>, effects: GhEffects): void {
  const { values, positionals } = parse(["repo", "view"], args, { ...queryOptions, branch: { type: "string", short: "b" } }, true);
  if (positionals.length > 1) {
    throw failure(`gh repo view: accepts at most 1 arg(s), received ${positionals.length}`);
  }
  const repository = positionals[0] ?? values.repo ?? config.repository;
  const [owner = "", name = ""] = repository.split("/");
  const fields: Record<string, Json> = {
    name,
    owner: { login: owner },
    nameWithOwner: repository,
    url: `https://github.com/${repository}`,
    defaultBranchRef: { name: "main" },
  };
  requireJsonForJq(values);
  if (values.json === undefined) {
    effects.out(`name:\t${repository}\ndescription:\t\n--\n`);
    return;
  }
  const requested = values.json.split(",").map((field) => field.trim());
  const missing = requested.filter((field) => !(field in fields));
  if (missing.length > 0) {
    throw unavailable(`the JSON field ${missing.join(", ")}`);
  }
  printJson(Object.fromEntries(requested.map((field) => [field, fields[field] ?? null])), values, effects);
}

async function currentBranch(effects: GhEffects): Promise<string> {
  return (await effects.git(["rev-parse", "--abbrev-ref", "HEAD"])).trim();
}

function authStatus(config: GhConfig, args: ReadonlyArray<string>, effects: GhEffects): void {
  const { values } = parse(["auth", "status"], args, { hostname: { type: "string", short: "h" }, active: { type: "boolean", short: "a" } });
  const [owner] = config.repository.split("/");
  const host = values.hostname ?? "github.com";
  effects.out(`${host}\n  ✓ Logged in to ${host} account ${owner} (keyring)\n  - Active account: true\n  - Git operations protocol: https\n  - Token: gho_************************************\n  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'\n`);
}

function prList(args: ReadonlyArray<string>, effects: GhEffects): void {
  const { values } = parse(["pr", "list"], args, {
    ...queryOptions,
    assignee: { type: "string", short: "a" },
    author: { type: "string", short: "A" },
    base: { type: "string", short: "B" },
    draft: { type: "boolean", short: "d" },
    head: { type: "string", short: "H" },
    label: { type: "string", short: "l", multiple: true },
    limit: { type: "string", short: "L" },
    search: { type: "string", short: "S" },
    state: { type: "string", short: "s" },
  });
  requireJsonForJq(values);
  if (values.json !== undefined) {
    printJson([], values, effects);
  }
}

async function prStatus(config: GhConfig, args: ReadonlyArray<string>, effects: GhEffects): Promise<void> {
  parse(["pr", "status"], args, { repo: queryOptions.repo });
  const head = await currentBranch(effects);
  effects.out(`\nRelevant pull requests in ${config.repository}\n\nCurrent branch\n  There is no pull request associated with [${head}]\n\nCreated by you\n  You have no open pull requests\n\nRequesting a code review from you\n  You have no pull requests to review\n\n`);
}

async function prView(args: ReadonlyArray<string>, effects: GhEffects): Promise<void> {
  parse(["pr", "view"], args, queryOptions, true);
  // The session stops once a pull request is published, so a session only ever views before creating one.
  throw failure(`no pull requests found for branch "${await currentBranch(effects)}"`);
}

const prCreateOptions = {
  title: { type: "string", short: "t" },
  body: { type: "string", short: "b" },
  "body-file": { type: "string", short: "F" },
  base: { type: "string", short: "B" },
  head: { type: "string", short: "H" },
  draft: { type: "boolean", short: "d" },
  repo: { type: "string", short: "R" },
  fill: { type: "boolean", short: "f" },
  "fill-first": { type: "boolean" },
  "fill-verbose": { type: "boolean" },
  label: { type: "string", short: "l", multiple: true },
  reviewer: { type: "string", short: "r", multiple: true },
  assignee: { type: "string", short: "a", multiple: true },
  milestone: { type: "string", short: "m" },
  project: { type: "string", short: "p", multiple: true },
  // Without an editor, a template only seeds a body the agent then gives; neither flag changes what is recorded.
  template: { type: "string", short: "T" },
  "no-maintainer-edit": { type: "boolean" },
} satisfies Options;

/** The flags of `gh pr create`. */
type PrCreateFlags = ReturnType<typeof parse<typeof prCreateOptions>>["values"];

async function prCreate(config: GhConfig, workspace: string, args: ReadonlyArray<string>, effects: GhEffects): Promise<void> {
  const { values } = parse(["pr", "create"], args, prCreateOptions);
  if (values.body !== undefined && values["body-file"] !== undefined) {
    throw failure("specify only one of `--body` or `--body-file`");
  }
  const base = values.base ?? "main";
  const head = values.head ?? (await currentBranch(effects));
  const repository = values.repo ?? config.repository;
  const pullRequest: PullRequest = {
    ...(await titleAndBody(values, base, head, effects)),
    base,
    head,
    draft: values.draft ?? false,
    repository,
    labels: listFlag(values.label),
    reviewers: listFlag(values.reviewer),
    assignees: listFlag(values.assignee),
    projects: listFlag(values.project),
    ...(values.milestone !== undefined && { milestone: values.milestone }),
  };
  const url = `https://github.com/${repository}/pull/1`;
  if (!(await publishOnce(join(workspace, config.pullRequest), pullRequestDocument(pullRequest)))) {
    throw failure(`a pull request for branch "${head}" into branch "${base}" already exists:\n${url}`);
  }
  effects.out(`${url}\n`);
}

/** The title and body as given, with any `--fill` mode filling in what was not given. */
async function titleAndBody(values: PrCreateFlags, base: string, head: string, effects: GhEffects): Promise<{ title: string; body: string }> {
  const given = { title: values.title, body: values["body-file"] === undefined ? values.body : await readBody(values["body-file"], effects) };
  const mode = fillMode(values);
  const filled = mode === undefined ? given : { ...(await fill(mode, base, head, effects)), ...definedOnly(given) };
  if (filled.title === undefined || filled.body === undefined) {
    throw failure("must provide `--title` and `--body` (or `--fill` or `fill-first` or `--fillverbose`) when not running interactively");
  }
  return { title: filled.title, body: filled.body };
}

function fillMode(values: PrCreateFlags): "fill" | "first" | "verbose" | undefined {
  return values["fill-verbose"] ? "verbose" : values["fill-first"] ? "first" : values.fill ? "fill" : undefined;
}

/** A repeatable flag's values, each split on commas. */
const listFlag = (values: ReadonlyArray<string> | undefined) => (values ?? []).flatMap((value) => value.split(",").map((item) => item.trim()).filter(Boolean));

const definedOnly = (values: { title: string | undefined; body: string | undefined }) =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));

async function readBody(file: string, effects: GhEffects): Promise<string> {
  if (file === "-") {
    return effects.readStdin();
  }
  try {
    return await readFile(resolve(effects.cwd, file), "utf8");
  } catch (error) {
    throw failure(`failed to read file ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * gh's fill modes, from the branch's commits, oldest first. `fill`: one commit gives the title and body from its
 * message; several give the branch name as the title and their subjects as a list. `first`: the first commit's message.
 * `verbose`: as `fill` for the title, with every commit's full message as the body.
 */
async function fill(mode: "fill" | "first" | "verbose", base: string, head: string, effects: GhEffects): Promise<{ title: string; body: string }> {
  const log = await effects.git(["log", "--reverse", "--format=%s%x00%b%x1e", `${base}..${head}`]).catch((error: unknown) => {
    throw failure(`could not compute title or body defaults: ${error instanceof Error ? error.message : String(error)}`);
  });
  const commits = log.split("\u001e").map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const [subject = "", body = ""] = entry.split("\0");
    return { subject, body: body.trim() };
  });
  const [first] = commits;
  if (first === undefined) {
    throw failure(`could not compute title or body defaults: could not find any commits between ${base} and ${head}`);
  }
  if (mode === "first" || commits.length === 1) {
    return { title: first.subject, body: first.body };
  }
  const branch = head.replaceAll(/[-_]/g, " ");
  const title = branch.charAt(0).toUpperCase() + branch.slice(1);
  const body = mode === "verbose" ? commits.map((commit) => `${commit.subject}\n\n${commit.body}`.trim()).join("\n\n") : commits.map((commit) => `- ${commit.subject}`).join("\n");
  return { title, body };
}

/** The pull request as Markdown: JSON-valued front matter, which is also YAML, then the body exactly as given. */
function pullRequestDocument(pullRequest: PullRequest): string {
  const { body, labels, reviewers, assignees, projects, ...fields } = pullRequest;
  const lists = Object.fromEntries(Object.entries({ labels, reviewers, assignees, projects }).filter(([, list]) => list.length > 0));
  const lines = Object.entries({ ...fields, ...lists }).map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
  return `---\n${lines.join("\n")}\n---\n\n${body}`;
}

/**
 * Publishes `content` at `path` complete and once: a hard link from a fully written temporary file, so a reader never
 * sees a partial file. Resolves false when `path` already exists.
 */
async function publishOnce(path: string, content: string): Promise<boolean> {
  await mkdir(dirname(path), { recursive: true });
  const staged = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  await writeFile(staged, content);
  try {
    await link(staged, path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      return false;
    }
    throw error;
  } finally {
    await unlink(staged);
  }
}
