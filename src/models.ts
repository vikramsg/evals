/**
 * Data models for context evaluations. Each schema validates and serializes one value that crosses a boundary: the
 * benchmark, the resolved run configuration, what a trial produced, and what a judge decided. Workflow logic lives in the modules that act.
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

/**
 * One edit to a fixture file. `modify` replaces a unique match; an empty `find` requires an empty file. `patch` applies
 * a one-file unified diff whose context lines must match exactly.
 */
export const FileEdit = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("add"), path: FixturePath, content: z.string(), executable: z.boolean().optional() }),
  z.object({ kind: z.literal("modify"), path: FixturePath, find: z.string(), replace: z.string() }),
  z.object({ kind: z.literal("delete"), path: FixturePath }),
  z.object({ kind: z.literal("patch"), path: FixturePath, patch: z.string().min(1) }),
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

/**
 * A model given as `<providerID>/<model ID>`, optionally followed by `#<variant>`, such as `azure/gpt-6.2-sol#high`. The
 * model ID may contain `/`.
 */
export const ModelSpec = z
  .string()
  .regex(/^[^/#]+\/[^#]+(#.+)?$/, "must be <provider>/<model> or <provider>/<model>#<variant>")
  .transform((spec) => {
    const slash = spec.indexOf("/");
    const hash = spec.indexOf("#");
    const providerID = spec.slice(0, slash);
    return hash === -1 ? { providerID, id: spec.slice(slash + 1) } : { providerID, id: spec.slice(slash + 1, hash), variant: spec.slice(hash + 1) };
  });

/** Sessions at once unless the command sets `--concurrency`; omitted means the harness's own default. */
const HarnessConcurrency = z.int().positive().optional();

/** Task sessions run as an OpenCode agent on `model`, inside the sandbox runtime. */
export const OpenCodeHarness = z.strictObject({ kind: z.literal("opencode"), model: Model, agent: z.string().min(1), concurrency: HarnessConcurrency });
export type OpenCodeHarness = z.infer<typeof OpenCodeHarness>;

/**
 * Task sessions run in the Antigravity CLI (`agy acp`) on the host under agy's own sandbox. `model` is an agy model ID,
 * such as `gemini-4-neon-high`, which names its thinking level.
 */
export const AgyHarness = z.strictObject({ kind: z.literal("agy"), model: z.string().min(1), concurrency: HarnessConcurrency });
export type AgyHarness = z.infer<typeof AgyHarness>;

/** The agent program every task session runs, with its model. Held fixed across variants. */
export const HarnessProfile = z.discriminatedUnion("kind", [OpenCodeHarness, AgyHarness]);
export type HarnessProfile = z.infer<typeof HarnessProfile>;

/** A harness profile's key in the evals config, which `--harness` names. */
const HarnessName = z.string().regex(/^[a-z0-9-]+$/);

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

/**
 * A search for the context change instead of a given one. Each proposal edits only `editablePaths`, starting from the
 * fixture's files, and runs on `trialsPerProposal` fresh trials of each task it searches on. The judge model writes
 * the proposals, billed at the cost OpenCode reports. Search scores only select a change; `evals compare` then compares
 * it afresh. Each task's trial slot is one search example.
 */
export const ContextOptimization = z.strictObject({
  maxProposals: z.int().positive(),
  trialsPerProposal: z.int().positive(),
  editablePaths: z
    .array(FixturePath)
    .min(1)
    .refine((paths) => new Set(paths).size === paths.length, "editable paths must be unique"),
});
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
  /** The task's own fixture source; omitted means the benchmark's. */
  fixture: FixtureSource.optional(),
  /** Earlier turns, alternating and starting with `user`; `prompt` is the user turn after the last assistant turn. */
  seed: z
    .array(SeedTurn)
    .min(2)
    .refine(
      (seed) => seed.length % 2 === 0 && seed.every((turn, index) => turn.role === (index % 2 === 0 ? "user" : "assistant")),
      "seed turns alternate, starting with `user` and ending with `assistant`",
    )
    .optional(),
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

export const TrialExecution = z.strictObject(trialShape);
export type TrialExecution = z.infer<typeof TrialExecution>;

/** A task's key in a benchmark or a calibration suite. */
export const TaskId = z.string().regex(/^[a-z0-9-]+$/);

/** What agents do wrong, the failure a benchmark tests context changes against, in one or two plain sentences. */
const Problem = z.string().trim().min(1);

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
export const CapturedOutcome = z.object({
  kind: z.literal("captured"),
  trialId: z.string(),
  files: CapturedFiles,
  session: SessionReport,
});
export type CapturedOutcome = z.infer<typeof CapturedOutcome>;

/** `costUSD` is the session's cost when it ran to a report but its outcome cannot be judged. */
export const ErrorOutcome = z.object({ kind: z.literal("error"), trialId: z.string(), error: z.string(), costUSD: z.number().optional() });
export type ErrorOutcome = z.infer<typeof ErrorOutcome>;

export const Outcome = z.discriminatedUnion("kind", [CapturedOutcome, ErrorOutcome]);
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
export const ScoredJudgment = z.object({
  kind: z.literal("scored"),
  blindId: z.string(),
  checks: z.record(z.string(), z.object({ passed: z.boolean(), reason: z.string() })),
  report: ModelReport,
  invalidReplies: z.array(InvalidReply).optional(),
});
export type ScoredJudgment = z.infer<typeof ScoredJudgment>;

const ErrorJudgment = z.object({ kind: z.literal("error"), blindId: z.string(), error: z.string(), invalidReplies: z.array(InvalidReply).optional() });

export const Judgment = z.discriminatedUnion("kind", [ScoredJudgment, ErrorJudgment]);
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

/**
 * What a failing expectation needs among its rubric's required checks: one of any kind, or one of a named kind. `any`
 * is not a check kind; it stands for every required check.
 */
const FailureNeeds = {
  fail: { kind: "any", check: "a required check" },
  "fail-precision": { kind: "precision", check: "a required precision check" },
  "fail-recall": { kind: "recall", check: "a required recall check" },
} as const satisfies Record<Exclude<CalibrationExpectation["kind"], "pass" | "checks">, { kind: string; check: string }>;

/**
 * One rubric and the known submissions it is calibrated on. Parsing it rejects a repeated case ID and an expectation
 * the rubric cannot meet, so a mistake fails before any paid call.
 */
export const CalibrationTask = z
  .strictObject({ rubric: Rubric, cases: z.array(CalibrationEntry).min(1) })
  .superRefine(({ rubric, cases }, context) => {
    const ids = cases.map((entry) => entry.id);
    for (const id of new Set(ids.filter((id, index) => ids.indexOf(id) !== index))) {
      context.addIssue({ code: "custom", path: ["cases"], message: `case ID ${id} is used more than once` });
    }
    const required = new Set(rubric.checks.flatMap((check) => (check.required ? ["any", check.kind ?? "any"] : [])));
    const known = new Set(rubric.checks.map((check) => check.id));
    for (const [index, { id, expect }] of cases.entries()) {
      const needs = expect.kind === "pass" || expect.kind === "checks" ? undefined : FailureNeeds[expect.kind];
      const unknown = expect.kind === "checks" ? Object.keys(expect.checks).filter((check) => !known.has(check)) : [];
      const reasons = [
        ...(needs === undefined || required.has(needs.kind) ? [] : [`\`${expect.kind}\` needs ${needs.check} in the rubric`]),
        ...(unknown.length === 0 ? [] : [`the rubric has no check ${unknown.join(", ")}`]),
      ];
      for (const reason of reasons) {
        context.addIssue({ code: "custom", path: ["cases", index, "expect"], message: `case ${id}: ${reason}` });
      }
    }
  });
export type CalibrationTask = z.infer<typeof CalibrationTask>;

/** A calibration file: the judge model and, per task, a rubric with known submissions and the verdict each expects. */
export const CalibrationSuite = z.strictObject({
  model: Model,
  tasks: z.record(TaskId, CalibrationTask).refine((tasks) => Object.keys(tasks).length > 0, "a calibration suite needs at least one task"),
});
export type CalibrationSuite = z.infer<typeof CalibrationSuite>;

/** How a benchmark task's trials run: the trial itself and permission rules added after the benchmark's. */
export const BenchmarkTaskExecution = TrialExecution.extend({ permissions: z.array(PermissionRule).optional() });

/**
 * One task of a benchmark: how its trials run, how their outcomes are judged, the known submissions that calibrate its
 * rubric, the pass rate a candidate must reach, and how many trials per variant `evals compare` runs.
 */
export const BenchmarkTask = z
  .strictObject({
    execution: BenchmarkTaskExecution,
    judgment: Rubric,
    /** Known submissions for this task's rubric and the verdict each expects, which `evals calibrate` judges. */
    calibration: z.array(CalibrationEntry).min(1).optional(),
    /** The pass rate a candidate must reach, an input rather than a measured value. */
    target: z.number().gt(0).lte(1),
    /** Trials per variant of `evals compare`; omitted means 5. `evals pilot` runs 3 unless `--trials` says otherwise. */
    trialsPerVariant: z.int().positive().optional(),
  })
  .superRefine(({ judgment, calibration }, context) => {
    if (calibration === undefined) {
      return;
    }
    const checked = CalibrationTask.safeParse({ rubric: judgment, cases: calibration });
    for (const issue of checked.success ? [] : checked.error.issues) {
      context.addIssue({ code: "custom", path: ["calibration", ...issue.path.slice(1)], message: issue.message });
    }
  });
export type BenchmarkTask = z.infer<typeof BenchmarkTask>;

/**
 * Tasks kept out of search, whose results decide together whether each candidate is accepted: their passes are pooled,
 * and a candidate must pass strictly more of them than the baseline. Each task's own decisions are still reported.
 */
export const Holdout = z
  .array(TaskId)
  .min(1)
  .refine((tasks) => new Set(tasks).size === tasks.length, "holdout task IDs must be unique");

/** A benchmark's fields, before the checks across its fixture, search, holdout and tasks. */
const BenchmarkObject = z.strictObject({
  problem: Problem,
  /** The fixture source of every task that names none of its own. */
  fixture: FixtureSource.optional(),
  /** Permission rules of every task session; a task's own rules come after them, and the last matching rule wins. */
  permissions: z.array(PermissionRule).optional(),
  /** A judge-only reference outcome every judgment may use. */
  reference: Reference.optional(),
  holdout: Holdout.optional(),
  /** How `evals search` searches for a context change on the benchmark's non-holdout tasks. */
  search: ContextOptimization.optional(),
  tasks: z.record(TaskId, BenchmarkTask).refine((tasks) => Object.keys(tasks).length > 0, "a benchmark needs at least one task"),
});

/**
 * What a benchmark module's default export resolves to: what a context change is measured against. The harness, the judge
 * model and the candidates are not part of it; the evals config and the command give them.
 */
export const Benchmark = BenchmarkObject.superRefine(({ fixture, holdout, search, tasks }, context) => {
  const entries = Object.entries(tasks);
  const editable = search?.editablePaths ?? [];
  const issues = [
    ...entries.filter(([, task]) => !fixture && !task.execution.fixture).map(([id]) => `task ${id} needs a fixture: give the benchmark's or its own`),
    ...(holdout ?? []).filter((id) => !Object.hasOwn(tasks, id)).map((id) => `holdout task ${id} is not a task of the benchmark`),
    // A proposal must not write the outcome it is scored on, nor a file the task withholds from the agent.
    ...entries
      .filter(([, { execution }]) => editable.some((path) => execution.withheld.includes(path) || (execution.outcome.paths ?? []).includes(path)))
      .map(([id]) => `editable paths must not be task ${id}'s outcome files or withheld files`),
  ];
  for (const message of issues) {
    context.addIssue({ code: "custom", message });
  }
});
export type Benchmark = z.infer<typeof Benchmark>;
export type BenchmarkInput = z.input<typeof Benchmark>;

/** A run's directory name: its UTC start time to the second and four random hex digits, such as `2026-12-29T175500Z-a3f9`. */
export const RunId = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{6}Z-[0-9a-f]{4}$/).brand<"RunId">();
export type RunId = z.infer<typeof RunId>;

/** A selected task as a run runs it: its benchmark fixture and permissions resolved. */
const ResolvedTaskExecution = TrialExecution.extend({ fixture: FixtureSource, permissions: z.array(PermissionRule) });

const RecordedChecks = z.object({
  checks: z.object({ required: z.array(z.string()), reported: z.array(z.string()), precision: z.array(z.string()), recall: z.array(z.string()) }),
});

/** A selected task in `run.json`: its checks, but not the judge's materials or example, which the benchmark rebuilds. */
const SearchedTask = z.object({ execution: ResolvedTaskExecution, judgment: RecordedChecks });
const ComparedTask = SearchedTask.extend({ experiment: z.object({ trialsPerVariant: z.int().positive(), target: z.number().gt(0).lte(1) }) });

/** What every command's `run.json` records. Credentials are never part of it. */
const runShape = {
  run: z.object({ id: RunId, started: z.iso.datetime(), benchmark: z.object({ path: z.string() }), harness: HarnessName }),
  problem: Problem,
  environment: z.object({ runtime: z.object({ platform: z.string(), node: z.string() }), model: Model }),
  execution: z.object({ harness: HarnessProfile, sessionTimeoutMinutes: z.number().positive(), maxStepsPerSession: z.int().positive() }),
  judgment: z.object({ judgmentTimeoutMinutes: z.number().positive(), judgmentsPerOutcome: z.literal(1), reference: Reference.optional() }),
};

const comparisonShape = {
  experiment: z.object({
    order: z.literal("shuffled"),
    /** A candidate is accepted when its pass rate is strictly higher than the baseline's and at least the target. */
    acceptance: z.literal("higher-than-baseline-and-at-least-target"),
    /** Present when every holdout task is selected, so the run pools their results. */
    holdout: Holdout.optional(),
  }),
  tasks: z.record(TaskId, ComparedTask),
};

/**
 * A candidate a comparison runs: where it came from, a path relative to the repository, `inline` or `run:<id>`, and the
 * context change it holds.
 */
export const CandidateRecord = z.object({ source: z.string(), contextChange: ContextChange });
export type CandidateRecord = z.infer<typeof CandidateRecord>;

/**
 * The resolved configuration of one run, written to its `run.json` when it starts: `pilot` runs the baseline alone,
 * `compare` the baseline and each candidate, `search` searches for a context change.
 */
export const RunConfiguration = z.discriminatedUnion("command", [
  z.object({ command: z.literal("pilot"), ...runShape, ...comparisonShape }),
  z.object({ command: z.literal("compare"), ...runShape, ...comparisonShape, candidates: z.record(CandidateName, CandidateRecord) }),
  z.object({ command: z.literal("search"), ...runShape, search: ContextOptimization, tasks: z.record(TaskId, SearchedTask) }),
]);
export type RunConfiguration = z.infer<typeof RunConfiguration>;

const invocationStart = { started: z.iso.datetime(), budgetUSD: z.number().positive(), concurrency: z.int().positive() };
const RunStop = z.object({ spentUSD: z.number(), stopped: z.boolean(), overBudget: z.boolean() });

/**
 * One command invocation that worked on a run: the first, and one per `--resume`. A `started` invocation that is not
 * the last ended without recording its spending, such as a crashed process.
 */
export const Invocation = z.discriminatedUnion("status", [
  z.object({ status: z.literal("started"), ...invocationStart }),
  z.object({ status: z.literal("finished"), ...invocationStart, finished: z.iso.datetime(), ...RunStop.shape }),
]);
export type Invocation = z.infer<typeof Invocation>;

const RunState = z.discriminatedUnion("status", [
  z.object({ status: z.literal("started"), invocations: z.array(Invocation).min(1) }),
  z.object({
    status: z.literal("finished"),
    finished: z.iso.datetime(),
    invocations: z.array(Invocation).min(1),
    /** The spending of every finished invocation together, and how the last one stopped. */
    totals: RunStop.extend({ search: OptimizationResult.shape.cost.extend({ selected: z.boolean() }).optional() }),
  }),
]);

/** A run's `run.json`: its configuration, and whether its last invocation is still working or has finished. */
export const RunRecord = z.intersection(RunConfiguration, RunState);
export type RunRecord = z.infer<typeof RunRecord>;

/** A recorded run as `GET /api/runs` lists it. */
export const RunSummary = runShape.run.extend({ command: z.enum(["pilot", "compare", "search"]), status: z.enum(["started", "finished"]) });
export type RunSummary = z.infer<typeof RunSummary>;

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
 * strictly higher and meets the target.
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
 * The pooled decision over a benchmark's holdout tasks, per candidate name. A candidate's decision is `incomplete` when a
 * holdout task has no result for it or an incomplete one.
 */
export const HoldoutResult = z.object({
  tasks: z.array(z.string()),
  baseline: Pooled,
  candidates: z.record(z.string(), Pooled.extend({ decision: Decision })),
});
export type HoldoutResult = z.infer<typeof HoldoutResult>;

export const Nonblank = z.string().refine((value) => value.trim() !== "", "must not be empty");

/**
 * The evals settings: where the fixture repository and the runs are, the judge and optimizer `model`, and the harness
 * profiles task sessions can run on, by name, with the one used when `--harness` is not given.
 */
export const Config = z
  .strictObject({
    repo: Nonblank.optional(),
    runsDir: Nonblank.optional(),
    model: Model.optional(),
    harnesses: z.record(HarnessName, HarnessProfile).optional(),
    defaultHarness: HarnessName.optional(),
  })
  .refine(
    ({ harnesses, defaultHarness }) => defaultHarness === undefined || Object.hasOwn(harnesses ?? {}, defaultHarness),
    { message: "defaultHarness must name one of harnesses", path: ["defaultHarness"] },
  );
export type Config = z.infer<typeof Config>;

/** Which tasks a run runs: every task, the named ones, or the benchmark's search or holdout tasks. */
const AllTasks = z.object({ kind: z.literal("all") });
const OnlyTasks = z.object({ kind: z.literal("only"), ids: z.array(TaskId).min(1).readonly() });
export const TaskSelection = z.discriminatedUnion("kind", [AllTasks, OnlyTasks, z.object({ kind: z.literal("split"), split: z.enum(["search", "holdout"]) })]);
export type TaskSelection = z.infer<typeof TaskSelection>;

/** The tasks a search can run: every task or the named ones. A search never runs the holdout. */
const SearchTaskSelection = z.discriminatedUnion("kind", [AllTasks, OnlyTasks]);

/**
 * A candidate a comparison runs, by its name: read from a `.json`, `.patch` or `.diff` file, given inline, or the
 * candidate a finished search run selected.
 */
const FileCandidate = z.strictObject({ name: CandidateName, kind: z.literal("file"), path: Nonblank });

export const CandidateInput = z.discriminatedUnion("kind", [
  FileCandidate,
  z.strictObject({ name: CandidateName, kind: z.literal("inline"), contextChange: ContextChange }),
  z.strictObject({ name: CandidateName, kind: z.literal("run"), runId: RunId }),
]);
export type CandidateInput = z.infer<typeof CandidateInput>;

/** A comparison's candidates: at least one, each name used once. */
const CandidateInputs = z
  .array(CandidateInput)
  .min(1)
  .refine((candidates) => new Set(candidates.map(({ name }) => name)).size === candidates.length, "candidate names must be unique");

/** A `--candidate <name>=<path>`, split at its first `=` into a file {@link CandidateInput}. */
export const CandidateSpec = z
  .string()
  .regex(/^[^=]+=.+$/, "expected <name>=<path>")
  .transform((spec) => ({ name: spec.slice(0, spec.indexOf("=")), kind: "file" as const, path: spec.slice(spec.indexOf("=") + 1) }))
  .pipe(FileCandidate);

/** What every run takes once its paths are absolute and its harness and judge are resolved. */
const requestShape = { benchmark: Nonblank, budgetUSD: z.number().positive(), concurrency: z.int().positive().optional() };
const comparisonRequestShape = { ...requestShape, tasks: TaskSelection, trials: z.int().positive().optional(), resume: RunId.optional() };

/** A pilot, comparison or search to run, with its benchmark path and any candidate file paths absolute. */
export const RunRequest = z.discriminatedUnion("command", [
  z.object({ command: z.literal("pilot"), ...comparisonRequestShape }),
  z.object({ command: z.literal("compare"), ...comparisonRequestShape, candidates: CandidateInputs }),
  z.object({ command: z.literal("search"), ...requestShape, tasks: SearchTaskSelection }),
]);
export type RunRequest = z.infer<typeof RunRequest>;

/**
 * Where a trial of a recorded run stands: not yet captured, ended without an outcome, captured without a scored
 * judgment, or captured and scored. A captured outcome whose judgment failed is `captured`, so it is judged again.
 */
export const TrialState = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("pending"), trialId: z.string(), variant: Variant }),
  z.object({ kind: z.literal("errored"), trialId: z.string(), variant: Variant, outcome: ErrorOutcome }),
  z.object({ kind: z.literal("captured"), trialId: z.string(), variant: Variant, outcome: CapturedOutcome }),
  z.object({ kind: z.literal("scored"), trialId: z.string(), variant: Variant, outcome: CapturedOutcome, blindId: z.string(), judgment: ScoredJudgment }),
]);
export type TrialState = z.infer<typeof TrialState>;

/** The paths of the candidate files a search wrote. */
const CandidateFiles = z.object({ json: z.string(), patch: z.string() });

/**
 * What a recorded run produced so far. A pilot or comparison: the result of each task that has one, and the holdout's
 * pooled decision if it was reached. A search: its optimization result once it was written, and its candidate files
 * when it selected a change.
 */
export const RunResult = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("comparison"), tasks: z.record(z.string(), ExperimentResult), holdout: HoldoutResult.nullable() }),
  z.object({ kind: z.literal("search"), optimization: OptimizationResult.nullable(), candidate: CandidateFiles.nullable() }),
]);
export type RunResult = z.infer<typeof RunResult>;

/** A run as it ended: its record and its result. */
export const RunOutput = z.object({ run: RunRecord, result: RunResult });
export type RunOutput = z.infer<typeof RunOutput>;

/** The candidate a search selected: its files, its context change and its unified diff. */
export const SearchCandidate = CandidateFiles.extend({ contextChange: ContextChange, diff: z.string() });
export type SearchCandidate = z.infer<typeof SearchCandidate>;

/** Which calibration cases are judged: every case, or those of the tasks in `only` and of those the named `cases`. */
export const CalibrationSelection = z.object({
  budgetUSD: z.number().positive(),
  only: z.array(TaskId).min(1).readonly().optional(),
  cases: z.array(CaseId).min(1).readonly().optional(),
  concurrency: z.int().positive().optional(),
});
export type CalibrationSelection = z.infer<typeof CalibrationSelection>;

/** A bundled agent skill and its directory. */
export const SkillSummary = z.object({ name: z.string(), path: z.string() });
export type SkillSummary = z.infer<typeof SkillSummary>;

/** One file of a bundled skill, as stored. */
export const SkillDocument = SkillSummary.extend({ file: z.string(), content: z.string() });
export type SkillDocument = z.infer<typeof SkillDocument>;

/** Where a bundled skill was installed. */
export const SkillInstallResult = z.object({ name: z.string(), destination: z.string() });
export type SkillInstallResult = z.infer<typeof SkillInstallResult>;

/** What every request that runs task sessions takes; relative paths are relative to the caller's directory. */
const sessionBody = {
  benchmark: Nonblank,
  budgetUSD: z.number().positive(),
  harness: HarnessName.optional(),
  concurrency: z.int().positive().optional(),
  judge: Model.optional(),
  repo: Nonblank.optional(),
};

/** The body of `POST /api/runs/pilot`: the baseline alone, three trials per task unless `trials` says otherwise. */
export const PilotBody = z.strictObject({ ...sessionBody, tasks: TaskSelection.default({ kind: "all" }), trials: z.int().positive().optional() });

/** The body of `POST /api/runs/compare`: the baseline and each candidate in blind, shuffled trials. */
export const CompareBody = PilotBody.extend({ candidates: CandidateInputs });

/** The body of `POST /api/runs/search`. */
export const SearchBody = z.strictObject({ ...sessionBody, tasks: SearchTaskSelection.default({ kind: "all" }) });

/** The body of `POST /api/runs/:id/resume`: the pilot or comparison as it was first started, so a change to it since is refused. */
export const ResumeBody = z.discriminatedUnion("command", [PilotBody.extend({ command: z.literal("pilot") }), CompareBody.extend({ command: z.literal("compare") })]);

/**
 * The body of `POST /api/calibrate`: a benchmark's calibration cases, judged by `judge` or the config's model, or a suite
 * given inline with its own model, and which of the cases to judge.
 */
export const CalibrateBody = z.discriminatedUnion("kind", [
  CalibrationSelection.extend({ kind: z.literal("benchmark"), benchmark: Nonblank, repo: Nonblank.optional(), judge: Model.optional() }).strict(),
  CalibrationSelection.extend({ kind: z.literal("inline"), suite: CalibrationSuite }).strict(),
]);
export type CalibrateBody = z.infer<typeof CalibrateBody>;

/** The body of `POST /api/judge`: one case, judged by `model`. */
export const JudgeBody = z.strictObject({
  model: Model,
  case: Case,
  blindId: z.string().min(1).optional(),
  // Node's timers cannot wait beyond a signed 32-bit count of milliseconds.
  timeoutMinutes: z.number().positive().max(2_147_483_647 / 60_000).default(15),
});

/** The body of `POST /api/skills/:name/install`: the skills directory, relative to the caller's, and whether to replace an existing installation. */
export const SkillInstallBody = z.strictObject({ directory: Nonblank, force: z.boolean().default(false) });

export const ApiMethod = z.enum(["GET", "POST"]);
export type ApiMethod = z.infer<typeof ApiMethod>;

export const DataSource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("inline"), text: z.string() }),
  z.object({ kind: z.literal("file"), path: Nonblank }),
  z.object({ kind: z.literal("stdin") }),
]);
export type DataSource = z.infer<typeof DataSource>;

/** One API request: its method, its path with any query string, the runs directory override and the JSON body's source. */
export const ApiRequest = z.object({
  method: ApiMethod,
  path: Nonblank,
  out: Nonblank.optional(),
  data: DataSource.optional(),
});
export type ApiRequest = z.infer<typeof ApiRequest>;
