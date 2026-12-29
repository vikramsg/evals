/**
 * Data models for context evaluations. Each schema validates and serializes one value that crosses a boundary: the
 * experiment definition, the resolved run configuration, what a trial produced, and what a judge decided. Workflow logic lives in the modules that act.
 */
import { z } from "zod";

/** The name of one candidate context s′ = s + Δ of a task, such as `manual` or `gepa`. */
export const CandidateName = z
  .string()
  .regex(/^[a-z0-9-]+$/)
  .refine((name) => name !== "baseline", "`baseline` names the starting context");

/** Which context a trial runs with: `baseline`, the starting context s, or the name of one of the task's candidates. */
export const Variant = z.union([z.literal("baseline"), CandidateName]);
export type Variant = z.infer<typeof Variant>;

/** A path relative to the fixture root, with no `..`, `.` or empty segment, so it cannot name a file outside it. */
export const FixturePath = z
  .string()
  .refine(
    (path) => path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..") && !/[\\\0]/.test(path),
    "must be a relative path inside the fixture",
  );
export type FixturePath = z.infer<typeof FixturePath>;

/** One edit to a fixture file. `modify` replaces a unique match; an empty `find` requires an empty file. */
export const FileEdit = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("add"), path: FixturePath, content: z.string(), executable: z.boolean().optional() }),
  z.object({ kind: z.literal("modify"), path: FixturePath, find: z.string(), replace: z.string() }),
  z.object({ kind: z.literal("delete"), path: FixturePath }),
]);
export type FileEdit = z.infer<typeof FileEdit>;

/** Δ: the edits that turn the baseline context into the candidate context. */
export const ContextChange = z.object({ description: z.string(), edits: z.array(FileEdit).min(1) });
export type ContextChange = z.infer<typeof ContextChange>;

const CommitId = z.string().regex(/^[0-9a-f]{40}$/);

/**
 * A public Git repository a task session can read, such as the upstream of a tool the change updates. The CLI fetches
 * each ref's commit once per run, by commit ID, so a later push upstream changes nothing. Every task session gets a
 * fresh, read-only bare copy at `../upstream/<name>` from its workspace, with no remote: a tag per ref on its pinned
 * commit with that commit's history, and `HEAD` detached at the last ref listed. Judges get no copy. A ref name is one
 * tag name segment, such as `v0.21.2`.
 */
export const UpstreamRepository = z.strictObject({
  // Public HTTPS only: git would fetch over SSH with the host's SSH config and keys.
  url: z.url({ protocol: /^https$/ }).refine((url) => !new URL(url).username && !new URL(url).password, "must not embed credentials"),
  refs: z
    .record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).refine((name) => !name.includes("..") && !name.endsWith(".lock")), CommitId)
    .refine((refs) => Object.keys(refs).length > 0, "an upstream repository needs at least one ref"),
});
export type UpstreamRepository = z.infer<typeof UpstreamRepository>;

/**
 * Where every task's starting filesystem comes from: two commits of a host repository. The base commit, minus
 * `exclude` prefixes and after `baseEdits`, becomes the fixture's single commit; the change commit's other changed
 * files are left uncommitted, except the task's withheld paths. `upstreamRepositories` are keyed by the `<name>` in
 * {@link UpstreamRepository}'s path.
 */
export const FixtureSource = z.object({
  baseCommit: CommitId,
  changeCommit: CommitId,
  exclude: z.array(FixturePath),
  baseEdits: z.array(FileEdit),
  upstreamRepositories: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]*$/), UpstreamRepository).optional(),
});
export type FixtureSource = z.infer<typeof FixtureSource>;

/**
 * Directories that exist for one sandboxed session. All are absolute host paths under `root`. `upstream`, the session's
 * read-only upstream repositories, exists only for a task that has them; `standIns`, the read-only launchers of the
 * task's stand-in commands, only for a task that has some.
 */
export const SandboxEnvironment = z.object({
  root: z.string(),
  workspace: z.string(),
  home: z.string(),
  state: z.string(),
  upstream: z.string().optional(),
  standIns: z.string().optional(),
});
export type SandboxEnvironment = z.infer<typeof SandboxEnvironment>;

/** What a sandboxed session may read, write and connect to. `allowRead` and `allowWrite` win over `denyRead`. */
export const SandboxPolicy = z.object({
  denyRead: z.array(z.string()),
  allowRead: z.array(z.string()),
  allowWrite: z.array(z.string()),
  allowedHosts: z.array(z.string()),
});
export type SandboxPolicy = z.infer<typeof SandboxPolicy>;

export const ModelRef = z.object({ providerID: z.string(), id: z.string(), variant: z.string() });
export type ModelRef = z.infer<typeof ModelRef>;

/**
 * A model OpenCode serves, by its provider and model ID, such as `azure`/`gpt-6.2-sol` or `claude-agent`/`opus`, and
 * optionally one of the model's variants, such as a reasoning effort. OpenCode's config and sign-in supply everything
 * else, and OpenCode reports each call's cost.
 */
export const Model = z.strictObject({ providerID: z.string().min(1), id: z.string().min(1), variant: z.string().min(1).optional() });
export type Model = z.infer<typeof Model>;

export const PermissionRule = z.object({
  action: z.string(),
  resource: z.string(),
  effect: z.enum(["allow", "deny"]),
});
export type PermissionRule = z.infer<typeof PermissionRule>;

/** Task sessions run as an OpenCode agent on `model`, inside the sandbox runtime. */
export const OpenCodeHarness = z.strictObject({ kind: z.literal("opencode"), model: Model, agent: z.string(), permissions: z.array(PermissionRule) });
export type OpenCodeHarness = z.infer<typeof OpenCodeHarness>;

/**
 * Task sessions run in the Antigravity CLI (`agy acp`) on the host under agy's own sandbox. `model` is an agy model ID,
 * such as `gemini-4-neon-high`, which names its thinking level.
 */
export const AgyHarness = z.strictObject({ kind: z.literal("agy"), model: z.string().min(1), permissions: z.array(PermissionRule) });
export type AgyHarness = z.infer<typeof AgyHarness>;

/** The agent program every task session runs, with its model and permissions. Held fixed across variants. */
export const ExecutionHarness = z.discriminatedUnion("kind", [OpenCodeHarness, AgyHarness]);
export type ExecutionHarness = z.infer<typeof ExecutionHarness>;

/** A judge-only reference outcome, such as the commit the maintainers accepted. Agents never see it. */
export const Reference = z.object({ acceptedCommit: CommitId });

/**
 * What the judge scores: the final content of named files (null when a file does not exist), or the final response,
 * optionally with named files, such as a stand-in's call log. Either way the judge also sees the question the session
 * stopped at, if it did.
 */
export const OutcomeSpec = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("files"), paths: z.array(FixturePath).min(1) }),
  z.object({ kind: z.literal("response"), paths: z.array(FixturePath).optional() }),
]);
export type OutcomeSpec = z.infer<typeof OutcomeSpec>;

/**
 * One check the judge answers yes or no. Only `required` checks decide a pass; the others are reported. `kind` says
 * whether the check guards precision (the outcome says nothing wrong or unneeded) or recall (it covers what it must).
 * The judge never sees it. In an experiment it is recorded in `run.json` for reading results and decides nothing; in
 * calibration it decides the `fail-precision` and `fail-recall` expectations.
 */
export const RubricCheck = z.object({ id: z.string(), question: z.string(), required: z.boolean(), kind: z.enum(["precision", "recall"]).optional() });

/**
 * The desired outcome D, stated as checks. `materials` is what the judge needs to know about the task, such as the
 * change under review; `example` is a judge-only illustration of a good outcome, not wording to match.
 */
export const Rubric = z.object({
  task: z.string(),
  materials: z.string(),
  checks: z
    .array(RubricCheck)
    .min(1)
    .refine((checks) => new Set(checks.map((check) => check.id)).size === checks.length, "check IDs must be unique"),
  example: z.string(),
});
export type Rubric = z.infer<typeof Rubric>;

const optimizationLimits = {
  maxProposals: z.int().positive(),
  trialsPerProposal: z.int().positive(),
};
const AceSettings = z.strictObject({
  maxEpochs: z.int().positive().default(2),
  maxReflectorRounds: z.int().positive().default(2),
  maxSectionSize: z.int().positive().default(6),
  allowDynamicSections: z.boolean().default(false),
});

/**
 * A search for the context change instead of a given one. Each proposal edits only `editablePaths`, starting from the
 * fixture's files, and runs on `trialsPerProposal` fresh trials of each task it searches on. The environment's model
 * writes the proposals, billed at the cost OpenCode reports. Search scores only select a change; the experiment then compares it afresh.
 * Each task's trial slot is one search example. ACE appends guidance to one editable file.
 */
export const ContextOptimization = z.discriminatedUnion("optimizer", [
  z.object({
    ...optimizationLimits,
    optimizer: z.literal("gepa").optional(),
    ace: z.never().optional(),
    editablePaths: z
      .array(FixturePath)
      .min(1)
      .refine((paths) => new Set(paths).size === paths.length, "editable paths must be unique"),
  }),
  z.object({
    ...optimizationLimits,
    optimizer: z.literal("ace"),
    editablePaths: z.tuple([FixturePath]),
    ace: AceSettings.prefault({}),
  }),
]);
export type ContextOptimization = z.infer<typeof ContextOptimization>;

/**
 * When a task session stops: when the agent finishes, once `path` is a regular file, such as a message it sends, or as
 * soon as the agent raises a question to the user. The runner checks about every quarter second and interrupts the
 * session; the outcome is read after it stopped, so whatever writes a stop file should publish it complete and once.
 * Which files are captured is the outcome's choice. A `question` stop needs a harness that does not deny the `question`
 * permission.
 */
export const StopCondition = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("completion") }),
  z.object({ kind: z.literal("file-created"), path: FixturePath }),
  z.object({ kind: z.literal("question") }),
]);
export type StopCondition = z.infer<typeof StopCondition>;

/** One earlier turn of the conversation a task session continues. */
export const SeedTurn = z.object({ role: z.enum(["user", "assistant"]), text: z.string().min(1) });
export type SeedTurn = z.infer<typeof SeedTurn>;

/**
 * A stand-in command on a task session's `PATH`, after the task's `bin`: an executable `name` that runs the Node module
 * `module`, an absolute host path, as `main(config, workspace)` with the command's arguments and standard streams, inside
 * the sandbox. `workspace` is the session's absolute workspace path. The session can read, but not write, only the
 * module file and the runner's runtime: `models`, `opencode/*` and the runner's dependencies. So a module beside the
 * evals entrypoint can import those, and a module elsewhere can import nothing of its own.
 */
export const StandIn = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9._-]+$/).refine((name) => name !== "." && name !== "..", "must be a command name"),
  module: z.string().refine((path) => path.startsWith("/"), "must be an absolute path"),
  config: z.record(z.string(), z.json()),
});
export type StandIn = z.infer<typeof StandIn>;

/** A proposal must not write the outcome it is scored on, nor a file the task withholds from the agent. */
const editableIsNotOutcome = (editablePaths: ReadonlyArray<string>, { withheld, outcome }: { withheld: ReadonlyArray<string>; outcome: OutcomeSpec }) =>
  editablePaths.every((path) => !withheld.includes(path) && !(outcome.paths ?? []).includes(path));

/**
 * What every trial of a task runs, whichever context it has: the prompt, the files left out of its change, what to
 * capture, and optionally when to stop, its own fixture source, the conversation it continues, a workspace directory of
 * command scripts, the files those scripts write when the session ran a command they do not simulate, and host-provided
 * stand-in commands.
 */
const trialShape = {
  prompt: z.string(),
  withheld: z.array(FixturePath),
  outcome: OutcomeSpec,
  /** Omitted means `completion`. */
  stopCondition: StopCondition.optional(),
  /** The task's own fixture source; omitted means the definition's. */
  fixture: FixtureSource.optional(),
  /** Earlier turns, alternating and starting with `user`; `prompt` is the user turn after the last assistant turn. */
  seed: z.array(SeedTurn).min(2).optional(),
  /** A workspace directory of command scripts put first on the session's `PATH`, for commands the task must not run for real. */
  bin: FixturePath.optional(),
  /**
   * Files a `bin` script writes when the agent ran a command it does not simulate. When one exists after the session, the
   * trial has no outcome, because the session's world was not the one the task describes.
   */
  simulationErrorPaths: z.array(FixturePath).optional(),
  /** Host-provided stand-in commands, each with a unique name. */
  standIns: z
    .array(StandIn)
    .refine((standIns) => new Set(standIns.map((standIn) => standIn.name)).size === standIns.length, "stand-in names must be unique")
    .optional(),
};

const seedAlternates = ({ seed = [] }: { seed?: ReadonlyArray<SeedTurn> | undefined }) =>
  seed.length % 2 === 0 && seed.every((turn, index) => turn.role === (index % 2 === 0 ? "user" : "assistant"));
const seedMessage = "seed turns alternate, starting with `user` and ending with `assistant`";

export const TrialExecution = z.strictObject(trialShape).refine(seedAlternates, seedMessage);
export type TrialExecution = z.infer<typeof TrialExecution>;

/**
 * One candidate context: a given context change, an optimization that searches for one, or the change the
 * definition's `search` selects.
 */
export const Candidate = z.union([
  z.strictObject({ contextChange: ContextChange }),
  z.strictObject({ optimization: ContextOptimization }).refine(({ optimization }) => optimization.trialsPerProposal >= 2, "a one-task search needs at least two trials per proposal"),
  z.strictObject({ search: z.literal("definition") }),
]);
export type Candidate = z.infer<typeof Candidate>;

/** How a task's trials run, and the candidate contexts its experiment compares with the starting context. */
export const TaskExecution = z
  .strictObject({ ...trialShape, candidates: z.record(CandidateName, Candidate) })
  .refine(seedAlternates, seedMessage)
  .refine(
  (execution) => Object.values(execution.candidates).every((candidate) => !("optimization" in candidate) || editableIsNotOutcome(candidate.optimization.editablePaths, execution)),
  "editable paths must not be the task's outcome files or withheld files",
);
export type TaskExecution = z.infer<typeof TaskExecution>;

export const TaskExperiment = z.object({
  trialsPerVariant: z.int().positive(),
  /** The pass rate a candidate must reach, an experiment input rather than a measured value. */
  target: z.number().gt(0).lte(1),
});

/** One task: how its trials run, how their outcomes are judged, and how many trials the comparison needs. */
export const Task = z.object({ execution: TaskExecution, judgment: Rubric, experiment: TaskExperiment });
export type Task = z.infer<typeof Task>;

/** A task's key in a definition or a calibration suite. */
export const TaskId = z
  .string()
  .regex(/^[a-z0-9-]+$/)
  .refine((id) => id !== "shared-search", "`shared-search` names the definition search's output directory");

/**
 * One search for a context change across `tasks`: each example is one task's trial slot, and the selected change
 * then runs as every candidate `{ search: "definition" }`.
 */
export const DefinitionSearch = z
  .object({ tasks: z.array(TaskId).min(1), optimization: ContextOptimization })
  .refine(({ tasks }) => new Set(tasks).size === tasks.length, "search task IDs must be unique")
  .refine(({ tasks, optimization }) => tasks.length * optimization.trialsPerProposal >= 2, "a search needs at least two examples: tasks times trials per proposal");
export type DefinitionSearch = z.infer<typeof DefinitionSearch>;

/**
 * Tasks whose results decide together whether each candidate is accepted: their passes are pooled, and a candidate
 * must pass strictly more of them than the baseline. Each task's own decisions are still reported.
 */
export const Holdout = z
  .array(TaskId)
  .min(1)
  .refine((tasks) => new Set(tasks).size === tasks.length, "holdout task IDs must be unique");

/** What every judge call and optimizer call of a run uses: `model` judges and writes proposals. */
export const Environment = z.strictObject({ model: Model });

/** Whether a task's candidate runs the definition's search. */
const runsDefinitionSearch = (task: Task) => Object.values(task.execution.candidates).some((candidate) => "search" in candidate);

/** What is wrong with how a definition's search and holdout name its tasks. */
function definitionIssues({ search, holdout, tasks }: z.infer<typeof DefinitionObject>): Array<string> {
  const shared = Object.entries(tasks).filter(([, task]) => runsDefinitionSearch(task));
  return [
    ...Object.entries(tasks).flatMap(([id, task]) => (Object.keys(task.execution.candidates).length === 0 ? [`task ${id} needs at least one candidate`] : [])),
    ...(shared.length > 0 && !search ? ["a candidate that runs the definition's search needs the definition's search"] : []),
    ...(search ? searchIssues(search, tasks, shared) : []),
    ...(holdout ?? []).flatMap((id) => (!tasks[id] || search?.tasks.includes(id) ? [`holdout task ${id} must be a task the search does not run on`] : [])),
  ];
}

function searchIssues(search: DefinitionSearch, tasks: Record<string, Task>, shared: ReadonlyArray<[string, Task]>): Array<string> {
  return [
    ...search.tasks.flatMap((id) => {
      const task = tasks[id];
      return !task || !runsDefinitionSearch(task) ? [`search task ${id} must be a task with a candidate that runs the definition's search`] : [];
    }),
    // The selected change runs in every task with such a candidate, not only the tasks the search runs on.
    ...shared.flatMap(([id, task]) => (editableIsNotOutcome(search.optimization.editablePaths, task.execution) ? [] : [`editable paths must not be task ${id}'s outcome files or withheld files`])),
  ];
}

/** What agents do wrong, the failure an experiment tests context changes against, in one or two plain sentences. */
const Problem = z.string().trim().min(1);

/** A definition's fields, before the checks across its search, holdout and tasks. */
const DefinitionObject = z.object({
  problem: Problem,
  environment: Environment,
  execution: z.object({ harness: ExecutionHarness, fixture: FixtureSource }),
  judgment: z.object({ reference: Reference.optional() }),
  search: DefinitionSearch.optional(),
  holdout: Holdout.optional(),
  tasks: z.record(TaskId, Task).refine((tasks) => Object.keys(tasks).length > 0, "a definition needs at least one task"),
});

/**
 * What an experiment definition's default export resolves to: the problem it tests, the parts every task shares, and
 * the tasks by ID.
 */
export const Definition = DefinitionObject.superRefine((definition, context) => {
  for (const message of definitionIssues(definition)) {
    context.addIssue({ code: "custom", message });
  }
});
export type Definition = z.infer<typeof Definition>;
export type DefinitionInput = z.input<typeof Definition>;

export const RunId = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{6}Z$/).brand<"RunId">();
export type RunId = z.infer<typeof RunId>;

/**
 * The resolved configuration of one run, written to the run's `run.json`: the definition's problem, its shared parts
 * with the limits the run applied, and the selected tasks, with the candidates the run compares, their checks but without the
 * judge's materials or example, which the definition rebuilds from its commits. A task with no candidates runs its
 * baseline only. Credentials are never part of it.
 */
export const RunConfiguration = z.object({
  run: z.object({ id: RunId, started: z.iso.datetime(), definition: z.object({ path: z.string() }) }),
  problem: Problem,
  environment: z.object({
    runtime: z.object({ platform: z.string(), node: z.string() }),
    model: Model,
    session: z.object({ maxStepsPerSession: z.int().positive() }),
  }),
  execution: z.object({ harness: ExecutionHarness, sessionTimeoutMinutes: z.number().positive(), fixture: FixtureSource }),
  judgment: z.object({
    judgmentTimeoutMinutes: z.number().positive(),
    judgmentsPerOutcome: z.literal(1),
    reference: Reference.optional(),
  }),
  experiment: z.object({
    orchestration: z.object({ concurrency: z.int().positive(), order: z.literal("shuffled"), budgetUSD: z.number().positive() }),
    /** A candidate is accepted when its pass rate is strictly higher than the baseline's and at least the target. */
    acceptance: z.literal("higher-than-baseline-and-at-least-target"),
    search: DefinitionSearch.optional(),
    holdout: Holdout.optional(),
  }),
  tasks: z.record(
    TaskId,
    z.object({
      execution: TaskExecution,
      judgment: z.object({
        checks: z.object({
          required: z.array(z.string()),
          reported: z.array(z.string()),
          precision: z.array(z.string()),
          recall: z.array(z.string()),
        }),
      }),
      experiment: TaskExperiment,
    }),
  ),
});
export type RunConfiguration = z.infer<typeof RunConfiguration>;

/** The starting content of one context file an optimization may change: the fixture's file after its base edits. */
export const Context = z.object({ path: FixturePath, content: z.string() });
export type Context = z.infer<typeof Context>;

/** A context change the optimizer generated, numbered in the order it was first evaluated. */
export const Proposal = z.object({ id: z.string(), contextChange: ContextChange });
export type Proposal = z.infer<typeof Proposal>;

/**
 * One judged search trial, as the optimizer learns from it: whether it passed every required check, its `score`, the
 * fraction of required checks it passed, the agent's response and the judge's reasons for the required checks it failed.
 */
export const TrialFeedback = z.object({ trialId: z.string(), passed: z.boolean(), score: z.number().min(0).max(1), response: z.string(), reasons: z.array(z.string()) });
export type TrialFeedback = z.infer<typeof TrialFeedback>;

/**
 * The judged search trials of one context. `incomplete` means a trial has no outcome or no judgment, so the context
 * has no score and the search stops.
 */
export const ContextScore = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("scored"), feedback: z.array(TrialFeedback), costUSD: z.number() }),
  z.object({ kind: z.literal("incomplete"), errors: z.array(z.string()), costUSD: z.number() }),
]);
export type ContextScore = z.infer<typeof ContextScore>;

/** A proposal's search score: the mean score of its search trials, so partial passes of the required checks count. */
export const ProposalResult = z.object({ proposal: Proposal, score: z.number(), feedback: z.array(TrialFeedback) });
export type ProposalResult = z.infer<typeof ProposalResult>;

/**
 * What a search produced. `starting` is the reference score of the unchanged context. `selectedChange` is the
 * proposal with the highest search score, the first generated on ties, among those scoring strictly higher than
 * `starting`; null when none does.
 */
export const OptimizationResult = z.object({
  starting: z.object({ score: z.number(), feedback: z.array(TrialFeedback) }),
  proposals: z.array(ProposalResult),
  /** Generated texts refused before they ran because they named a task-specific path. */
  rejected: z.array(z.string()),
  selectedChange: ContextChange.nullable(),
  cost: z.object({ searchUSD: z.number(), optimizerUSD: z.number(), trials: z.int(), optimizerCalls: z.int() }),
});
export type OptimizationResult = z.infer<typeof OptimizationResult>;

/** The finalized run artifact, including its stop status and measured costs. */
export const RunRecord = RunConfiguration.extend({
  run: RunConfiguration.shape.run.extend({ finished: z.iso.datetime() }),
  totals: z.object({
    spentUSD: z.number(),
    stopped: z.boolean(),
    overBudget: z.boolean(),
    searches: z.record(z.string(), OptimizationResult.shape.cost.extend({ selected: z.boolean() })).optional(),
  }),
});
export type RunRecord = z.infer<typeof RunRecord>;

export const Trial = z.object({ id: z.string(), experimentId: z.string(), variant: Variant, index: z.int().nonnegative() });
export type Trial = z.infer<typeof Trial>;

/** One question the agent put to the user, with the answers it offered. */
export const AskedQuestion = z.object({
  header: z.string(),
  question: z.string(),
  options: z.array(z.object({ label: z.string(), description: z.string().optional() })),
  /** Whether the user may pick several options. */
  multiple: z.boolean(),
  /** Whether the user may type an answer of their own. */
  custom: z.boolean(),
});
export type AskedQuestion = z.infer<typeof AskedQuestion>;

/**
 * How a session ended. `finished`: it went idle by itself, with the harness's outcome, such as `succeeded` or `failed`,
 * and, for a session that did not succeed, the harness's reason when it gave one. `stopped`: the runner interrupted it
 * because its stop file appeared. `asked`: the runner interrupted it at the first question the agent raised, with that
 * question form's questions. A stop counts only when the interrupt is what ended the session.
 */
export const SessionEnd = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("finished"), outcome: z.string(), error: z.string().optional() }),
  z.object({ kind: z.literal("stopped"), path: FixturePath }),
  z.object({ kind: z.literal("asked"), questions: z.array(AskedQuestion).min(1) }),
]);
export type SessionEnd = z.infer<typeof SessionEnd>;

/** What one task session reported about itself. An agy session reports no cost, so its `costUSD` is 0. */
export const SessionReport = z.object({
  response: z.string(),
  end: SessionEnd,
  models: z.array(ModelRef),
  /** Workspace-relative paths the agent read, and `skill:<id>` for each skill it loaded. */
  filesRead: z.array(z.string()),
  costUSD: z.number(),
  tokens: z.object({ input: z.int(), output: z.int(), reasoning: z.int() }),
});
export type SessionReport = z.infer<typeof SessionReport>;

const CapturedFiles = z.record(FixturePath, z.string().nullable());

/** What the blind judge sees of an outcome, without trial, variant or session metadata. */
export const Submission = z.strictObject({
  files: CapturedFiles,
  response: z.string().optional(),
  questions: z.array(AskedQuestion).optional(),
});
export type Submission = z.infer<typeof Submission>;

/**
 * One thing a judge scores: a rubric and a submission. A run's trial, a calibration case and a `POST /api/judge`
 * request each become one case.
 */
export const Case = z.strictObject({ rubric: Rubric, submission: Submission });
export type Case = z.infer<typeof Case>;

/**
 * A trial's result. `captured` holds O even when the agent changed nothing useful; `error` means the harness or the
 * session failed, so there is nothing to score.
 */
export const Outcome = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("captured"),
    trialId: z.string(),
    files: CapturedFiles,
    session: SessionReport,
  }),
  /** `costUSD` is the session's cost when it ran to a report but its outcome cannot be judged. */
  z.object({ kind: z.literal("error"), trialId: z.string(), error: z.string(), costUSD: z.number().optional() }),
]);
export type Outcome = z.infer<typeof Outcome>;

/** What one model call made outside a session, such as a judge call, answered, and its usage. */
export const ModelReport = z.object({
  response: z.string(),
  model: ModelRef,
  costUSD: z.number(),
  tokens: z.object({ input: z.int(), output: z.int(), reasoning: z.int() }),
});
export type ModelReport = z.infer<typeof ModelReport>;

/** A judge call that did not complete, that the model refused, or whose reply did not validate as a verdict: why, and what it answered and cost. */
export const InvalidReply = z.object({ error: z.string(), report: ModelReport });
export type InvalidReply = z.infer<typeof InvalidReply>;

/**
 * A judge's answer for one blinded outcome, keyed by its blind ID so the judge never sees the variant.
 * `invalidReplies`, oldest first, is present only when a judge call's reply was not a valid verdict.
 */
export const Judgment = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("scored"),
    blindId: z.string(),
    checks: z.record(z.string(), z.object({ passed: z.boolean(), reason: z.string() })),
    report: ModelReport,
    invalidReplies: z.array(InvalidReply).optional(),
  }),
  z.object({ kind: z.literal("error"), blindId: z.string(), error: z.string(), invalidReplies: z.array(InvalidReply).optional() }),
]);
export type Judgment = z.infer<typeof Judgment>;

/** A calibration case's key within its task. */
export const CaseId = z.string().regex(/^[a-z0-9-]+$/);

/**
 * What a calibration case expects the judge to decide about its submission. Only the rubric's required checks count,
 * except in `checks`, which names any checks by ID with the verdict each must get.
 *
 * - `pass`: every required check passes.
 * - `fail`: at least one required check fails.
 * - `fail-precision`: at least one required `precision` check fails, and every required `recall` check passes.
 * - `fail-recall`: at least one required `recall` check fails, and every required `precision` check passes.
 * - `checks`: each named check passes (`true`) or fails (`false`).
 */
export const CalibrationExpectation = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("pass") }),
  z.object({ kind: z.literal("fail") }),
  z.object({ kind: z.literal("fail-precision") }),
  z.object({ kind: z.literal("fail-recall") }),
  z.object({
    kind: z.literal("checks"),
    checks: z.record(z.string().min(1), z.boolean()).refine((checks) => Object.keys(checks).length > 0, "expected checks must not be empty"),
  }),
]);
export type CalibrationExpectation = z.infer<typeof CalibrationExpectation>;

/** One known submission in a calibration file and the verdict it expects. */
export const CalibrationEntry = z.strictObject({ id: CaseId, submission: Submission, expect: CalibrationExpectation });
export type CalibrationEntry = z.infer<typeof CalibrationEntry>;

/** One rubric and the known submissions it is calibrated on. */
export const CalibrationTask = z.strictObject({ rubric: Rubric, cases: z.array(CalibrationEntry).min(1) });
export type CalibrationTask = z.infer<typeof CalibrationTask>;

/** Why a case's expectation cannot be met by any verdict of its task's rubric, or undefined when it can. */
function unmeetableExpectation(rubric: Rubric, expect: CalibrationExpectation): string | undefined {
  const requires = (kind: "precision" | "recall") => rubric.checks.some((check) => check.required && check.kind === kind);
  switch (expect.kind) {
    case "pass":
      return undefined;
    case "fail":
      return rubric.checks.some((check) => check.required) ? undefined : "`fail` needs a required check in the rubric";
    case "fail-precision":
      return requires("precision") ? undefined : "`fail-precision` needs a required precision check in the rubric";
    case "fail-recall":
      return requires("recall") ? undefined : "`fail-recall` needs a required recall check in the rubric";
    case "checks": {
      const unknown = Object.keys(expect.checks).filter((id) => !rubric.checks.some((check) => check.id === id));
      return unknown.length === 0 ? undefined : `the rubric has no check ${unknown.join(", ")}`;
    }
    default:
      return expect satisfies never;
  }
}

/**
 * A calibration file: the judge model and, per task, a rubric with known submissions and the verdict each expects.
 * Parsing it rejects an expectation the rubric cannot meet, so a mistake fails before any paid call.
 */
export const CalibrationSuite = z
  .strictObject({
    model: Model,
    tasks: z.record(TaskId, CalibrationTask).refine((tasks) => Object.keys(tasks).length > 0, "a calibration suite needs at least one task"),
  })
  .superRefine(({ tasks }, context) => {
    for (const [taskId, task] of Object.entries(tasks)) {
      const ids = task.cases.map((entry) => entry.id);
      for (const id of new Set(ids.filter((id, index) => ids.indexOf(id) !== index))) {
        context.addIssue({ code: "custom", path: ["tasks", taskId, "cases"], message: `case ID ${id} is used more than once` });
      }
      for (const [index, entry] of task.cases.entries()) {
        const reason = unmeetableExpectation(task.rubric, entry.expect);
        if (reason !== undefined) {
          context.addIssue({ code: "custom", path: ["tasks", taskId, "cases", index, "expect"], message: `case ${entry.id}: ${reason}` });
        }
      }
    }
  });
export type CalibrationSuite = z.infer<typeof CalibrationSuite>;

/** One calibration entry composed with its task's rubric into the case the judge scores. */
export const CalibrationCase = z.strictObject({ taskId: TaskId, id: CaseId, case: Case, expect: CalibrationExpectation });
export type CalibrationCase = z.infer<typeof CalibrationCase>;

/**
 * Whether a judgment met its case's expectation. `mismatched` lists each way it did not; `error` means the judgment
 * itself failed, so there is no verdict to compare.
 */
export const CalibrationVerdict = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("matched") }),
  z.object({ kind: z.literal("mismatched"), mismatches: z.array(z.string()).min(1) }),
  z.object({ kind: z.literal("error"), error: z.string() }),
]);
export type CalibrationVerdict = z.infer<typeof CalibrationVerdict>;

export const CalibrationCaseResult = z.object({
  taskId: TaskId,
  caseId: CaseId,
  expect: CalibrationExpectation,
  verdict: CalibrationVerdict,
  judgment: Judgment,
  costUSD: z.number(),
});
export type CalibrationCaseResult = z.infer<typeof CalibrationCaseResult>;

/**
 * What `evals calibrate` printed. `calibrated` means at least one case ran, every case matched, and the run was
 * neither stopped nor over budget.
 */
export const CalibrationResult = z.object({
  model: Model,
  calibrated: z.boolean(),
  totals: z.object({
    cases: z.int().nonnegative(),
    matched: z.int().nonnegative(),
    mismatched: z.int().nonnegative(),
    errors: z.int().nonnegative(),
    spentUSD: z.number(),
    stopped: z.boolean(),
    overBudget: z.boolean(),
  }),
  results: z.array(CalibrationCaseResult),
});
export type CalibrationResult = z.infer<typeof CalibrationResult>;

/** How often one rubric check passed in a variant's scored trials, with the check's `required` and `kind`. */
export const CheckSummary = RubricCheck.pick({ required: true, kind: true }).extend({ scored: z.int(), passes: z.int() });
export type CheckSummary = z.infer<typeof CheckSummary>;

/** A variant's trials, scored trials and passes, and the passes of each rubric check by its ID; none when no trial ran. */
export const VariantSummary = z.object({
  trials: z.int(),
  scored: z.int(),
  passes: z.int(),
  passRate: z.number().nullable(),
  checks: z.record(z.string(), CheckSummary),
});
export type VariantSummary = z.infer<typeof VariantSummary>;

const Decision = z.enum(["accepted", "not-accepted", "incomplete"]);

/**
 * One candidate's decision against the shared baseline. `incomplete` means a trial of the candidate or the baseline
 * has no outcome or no judgment, so they cannot be compared; `accepted` means the candidate's observed pass rate is
 * strictly higher and meets the target. `not-accepted` with no trials means its search selected no change, so no
 * comparison ran.
 */
export const CandidateResult = VariantSummary.extend({ decision: Decision });
export type CandidateResult = z.infer<typeof CandidateResult>;

/** A task's result: the baseline's summary and each compared candidate's; a baseline-only run has no candidates. */
export const ExperimentResult = z.object({
  experimentId: z.string(),
  target: z.number(),
  baseline: VariantSummary,
  candidates: z.record(z.string(), CandidateResult),
});
export type ExperimentResult = z.infer<typeof ExperimentResult>;

const Pooled = z.object({ trials: z.int(), passes: z.int() });

/**
 * The pooled decision over a definition's holdout tasks, per candidate name. A candidate's decision is `incomplete`
 * when a holdout task has no result for it or an incomplete one. A task whose search selected no change has a
 * `not-accepted` result with no trials, so it pools no passes.
 */
export const HoldoutResult = z.object({
  tasks: z.array(z.string()),
  baseline: Pooled,
  candidates: z.record(z.string(), Pooled.extend({ decision: Decision })),
});
export type HoldoutResult = z.infer<typeof HoldoutResult>;

export const Nonblank = z.string().refine((value) => value.trim() !== "", "must not be empty");

export const CandidateSelection = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("all") }),
  z.object({ kind: z.literal("named"), names: z.array(Nonblank).min(1).readonly() }),
  z.object({ kind: z.literal("baseline-only") }),
]);
export type CandidateSelection = z.infer<typeof CandidateSelection>;

export const RunSelection = z.object({
  definition: Nonblank,
  budgetUSD: z.number().positive(),
  only: Nonblank.optional(),
  trials: z.int().positive().optional(),
  candidates: CandidateSelection,
  concurrency: z.int().positive().optional(),
});
export type RunSelection = z.infer<typeof RunSelection>;

/** Which calibration cases `evals calibrate` judges: every case in `file`, or those of task `only` and the named `cases`. */
export const CalibrationSelection = z.object({
  file: Nonblank,
  budgetUSD: z.number().positive(),
  only: TaskId.optional(),
  cases: z.array(CaseId).min(1).readonly().optional(),
  concurrency: z.int().positive().optional(),
});
export type CalibrationSelection = z.infer<typeof CalibrationSelection>;

export const ApiMethod = z.enum(["GET", "POST"]);
export type ApiMethod = z.infer<typeof ApiMethod>;

export const DataSource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("inline"), text: z.string() }),
  z.object({ kind: z.literal("file"), path: Nonblank }),
  z.object({ kind: z.literal("stdin") }),
]);
export type DataSource = z.infer<typeof DataSource>;

export const ApiRequest = z.object({
  method: ApiMethod,
  path: Nonblank,
  out: Nonblank.optional(),
  data: DataSource.optional(),
});
export type ApiRequest = z.infer<typeof ApiRequest>;

export const SkillRequest = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("list") }),
  z.object({ kind: z.literal("show"), name: Nonblank, file: Nonblank }),
  z.object({ kind: z.literal("path"), name: Nonblank }),
  z.object({ kind: z.literal("install"), name: Nonblank, directory: Nonblank, force: z.boolean() }),
]);
export type SkillRequest = z.infer<typeof SkillRequest>;
