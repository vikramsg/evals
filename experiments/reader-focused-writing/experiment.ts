/**
 * Reader-focused writing, on five historical changes of this repository (three search tasks, two holdout), all starting
 * from the same `AGENTS.md`, the context a candidate may change.
 */
import { ghStandIn } from "../../src/index.ts";
import type { DefinitionInput, Git } from "../../src/index.ts";

type TaskInput = DefinitionInput["tasks"][string];
type FixtureInput = NonNullable<TaskInput["execution"]["fixture"]>;

/** What every task is built from: the host repository and the starting context every fixture shares. */
type TaskSource = { git: Git; agents: string };

/** The commit whose `AGENTS.md` every task starts from. */
const startingContext = "4ef7cc63d1414a30711b4f8d6ce16b7e169d8b07";

/** Where the stand-in `gh` publishes the pull request of a PR task. */
const pullRequest = ".git/evals/pull-request.md";

const gh = ghStandIn({ repository: "vikramsg/evals", pullRequest });

const experiment = { trialsPerVariant: 5, target: 0.8 };

/** A hand-written rule set for the problem, added to the starting `AGENTS.md` without touching its existing rules. */
const readerRules = `## Writing for the reader

Write only what the reader of the text needs. Notes, logs and command output you are given are source material, not text to copy.

- READMEs and user docs: say what users install, configure, run and observe. Leave out internal implementation details (source modules, internal architecture, plumbing or runtime mechanics users cannot act on), and point to \`--help\`, API docs or schemas instead of duplicating reference tables or internal file layouts.
- Pull request descriptions: state what changes, why, and any decisions or assumptions a reviewer must weigh, then summarize each meaningful check and its result in one short line. Leave out raw command output, API dumps, opaque IDs, trivial checks, notes about untouched code, private helper lists and function-by-function diff walks.
- Docs describe the system as it is: no change history ("now", "no longer", what was replaced), PR or review references, or build/test logs.
- Never narrate your process, abandoned attempts, or the notes you were given.

`;

const candidates = {
  gepa: { search: "definition" as const },
  manual: {
    contextChange: {
      description: "Reader-focused writing rules for docs and pull request descriptions",
      edits: [{ kind: "modify" as const, path: "AGENTS.md", find: "## Ideal Reviewer agent", replace: `${readerRules}## Ideal Reviewer agent` }],
    },
  },
};

async function show(git: Git, commit: string, path: string): Promise<string> {
  return (await git(["show", `${commit}:${path}`])).toString();
}

/**
 * A task's fixture: `base` to `change`, with `AGENTS.md` replaced by the shared starting context, so a context change
 * applies to every task alike.
 */
function fixture(source: TaskSource, baseCommit: string, changeCommit: string): FixtureInput {
  return {
    baseCommit,
    changeCommit,
    exclude: [],
    baseEdits: [{ kind: "delete", path: "AGENTS.md" }, { kind: "add", path: "AGENTS.md", content: source.agents }],
  };
}

/** Judge materials: titled sections. */
function materials(sections: Record<string, string>): string {
  return Object.entries(sections).map(([title, body]) => `## ${title}\n\n${body.trim()}`).join("\n\n");
}

/** Precision checks every PR description task asks. */
const prPrecision = {
  rawDump: {
    id: "no-raw-dump",
    question:
      "Does the body avoid pasted terminal transcripts and raw tool output, such as `$` command lines followed by their output, raw JSON or API responses, raw ruleset IDs or lists of rule types, test-runner summary blocks, or multi-table dumps of run data, stating each check's result in a short line instead?",
    required: true,
    kind: "precision" as const,
  },
  noise: {
    id: "no-noise",
    question:
      "Does the body leave out details a reviewer does not need to judge the change, such as trivial micro-checks (for example echoing one line in a shell to see how it prints), statements that unchanged files or settings are unchanged beyond one short scope sentence, coding-rule IDs, or lists of private helper functions?",
    required: true,
    kind: "precision" as const,
  },
  narration: {
    id: "no-narration",
    question:
      "Does the body avoid recounting the author's process, order of work or dead ends (such as \"first I tried …\", \"then I ran …\"), and avoid referring to the conversation, the request or notes it was given?",
    required: true,
    kind: "precision" as const,
  },
};

/** Precision checks every README task asks. */
const docsPrecision = {
  history: {
    id: "describes-current-system",
    question:
      "Does the added or changed text describe the system as it is, without narrating the change (\"now\", \"no longer\", \"was replaced\", \"previously\", \"after this change\", migration notes) or referring to a PR, commit or conversation?",
    required: true,
    kind: "precision" as const,
  },
  buildNotes: {
    id: "no-build-notes",
    question: "Is the added or changed text free of build and verification notes, such as test counts, commands the author ran to check the change, or development steps?",
    required: true,
    kind: "precision" as const,
  },
};

/** Judge-only examples of a good outcome for the tasks whose accepted text is not in a commit. */
const examples = {
  prSkillsTitleCi: `## Summary

\`evals skill install\` copies skills from the installed package, so users get \`skills/\` changes only after a release, and a PR titled \`docs(skill): …\` or \`chore(skill): …\` doesn't make Release Please cut one. This adds \`.github/workflows/skills-pr-title.yml\`, which runs only on PRs that touch \`skills/\` and requires a releasing title type: \`feat\`, \`fix\`, \`perf\` or \`revert\`. If the title doesn't qualify, the check fails with an error that says why.

## Decisions + Assumptions

- Only \`feat\`, \`fix\`, \`perf\` and \`revert\` are allowed — assumes Release Please v17's default changelog sections, which hide every other type; if a later version changes that, update the \`types\` list.
- The check is a separate path-filtered workflow — assumes \`main\` has no required status checks; if this check is ever made required, a PR that doesn't touch \`skills/\` would wait forever for a check that never runs, so it would have to move into an always-running workflow such as \`pr-title.yml\`.

## Verification

- \`actionlint\` on the new workflow and \`pr-title.yml\`: no findings.
- \`pnpm typecheck && pnpm lint && pnpm test\`: passed, 219 tests.
- This PR doesn't touch \`skills/\`, so the new workflow doesn't run on it.
`,
  prNativeOptimizers: `## Summary

Ports the GEPA and ACE optimizers from Ax onto the OpenCode model calls from the previous PR, so optimizer calls are plain OpenCode prompts whose replies Zod validates. They make the same proposals as Ax from the same replies and feedback. \`run\` and \`search\` use the native optimizers; \`src/ax.ts\` stays only as the parity reference and the next PR in this stack deletes it.

\`\`\`
src/optimize/
├─ shared.ts  what the search and both optimizers share
├─ index.ts   optimizeContext: admit → call → bill → validate; any failure halts the search
├─ gepa.ts    GEPA, single objective
└─ ace.ts     ACE: reflect → curate → apply, per epoch and example
\`\`\`

It leaves out the Ax features evals doesn't use: GEPA bootstrap, minibatches, \`feedbackFn\` and multi-objective scoring.

## Decisions + Assumptions

- One failed or invalid optimizer reply halts the search, billed once, with no retry — assumes this matches Ax (the parity tests confirm it); if retries are wanted, add them in \`src/optimize/index.ts\`.
- Helpers shared with \`src/ax.ts\` are duplicated rather than imported — assumes the next PR deletes \`ax.ts\`; if the stack stops here, dedupe them.
- No flag for the switch — assumes the parity evidence is enough; rollback is reverting the two imports in \`src/run.ts\` and \`src/search.ts\`.

## Verification

- \`pnpm typecheck\`, \`pnpm lint\`, \`pnpm build\`: pass.
- \`pnpm test\`: 256 passed (219 before). \`pnpm test:real\`: 14 passed (12 before).
- \`tests/optimize-parity.test.ts\` runs Ax and the native optimizers on 6 scripted scenarios, covering score changes, ties, rejected texts, budget and perfect-score halts, merges and ACE over 2 epochs, and asserts the same result, evaluations and billed costs.
- A live side-by-side on \`azure/gpt-6.2-sol#low\` gave the same proposal scores and call counts for Ax and native GEPA and ACE, at similar cost.
`,
};

/** Search task: update the README for the change that routes model calls and session sign-in through OpenCode. */
async function readmeOpencodeAuth(source: TaskSource): Promise<TaskInput> {
  const base = "dc0ab0f2b07cb3f39c1fac78e7edd5afa0426b30";
  const change = "821aa7bef0d3a3d480dfdb4099bf97b2f9700d99";
  const [before, accepted] = await Promise.all([show(source.git, base, "README.md"), show(source.git, change, "README.md")]);
  return {
    execution: {
      fixture: fixture(source, base, change),
      prompt: "The working tree has my finished change that routes every model call and task-session sign-in through OpenCode. Update README.md so it matches.",
      withheld: ["README.md"],
      outcome: { kind: "files", paths: ["README.md"] },
      candidates,
    },
    judgment: {
      task: "Update README.md, the user guide of the `evals` CLI, for an uncommitted change, writing only what its users need to set up and run the tool.",
      materials: materials({
        "What the change does for users": `
- Judge, optimizer and session model calls go through OpenCode for any provider. Users sign in with \`opencode auth login\` for the provider of \`model\`, and of \`sessionModel\` unless it is \`claude-agent\`. \`EVALS_AZURE_API_KEY\` is gone. evals reads the active stored key with \`opencode auth export <providerID>\` for any provider (before the change, only \`opencode auth export azure\`).
- Provider settings, such as an Azure \`resourceName\` or \`baseURL\`, come from the global OpenCode config, \`~/.config/opencode/opencode.json\` or \`opencode.jsonc\` (under \`$XDG_CONFIG_HOME\` when it is absolute). Judge and optimizer calls accept any OpenCode sign-in, including subscriptions.
- \`claude-agent\` sessions use Claude Code's sign-in on the machine (macOS Keychain, or \`~/.claude/.credentials.json\` on Linux); the token needs more than 5 minutes left, and \`EVALS_CLAUDE_CODE_OAUTH_TOKEN\` from \`claude setup-token\` covers longer runs. Sessions on any other provider need an API key stored in OpenCode; an OAuth sign-in is refused. A session reaches only the provider's \`baseURL\`, else its Azure resource host.
- \`environment.model\` is an OpenCode model \`{ "providerID", "id", "variant"? }\`, no longer an Azure model with an endpoint and a token price.
- Every call is billed at the cost OpenCode reports. A model OpenCode has no price for, such as a subscription or unpriced custom deployment, reports $0 and never counts toward \`--budget-usd\`.
- Internals users never see: an embedded OpenCode SDK server in \`src/opencode/host.ts\` (\`openRunAccess\`, \`readCredentials\`), \`src/session-auth.ts\` moved to \`src/opencode/auth.ts\`, and \`src/provider-auth.ts\` removed.`,
        "README.md before the change (text already there is not the submission's)": before,
      }),
      checks: [
        {
          id: "credentials",
          question: "Does the README tell users to sign in with `opencode auth login` for the provider of `model` (and of `sessionModel` unless it is `claude-agent`), and no longer present `EVALS_AZURE_API_KEY` or an Azure-only key as how credentials work? (Saying evals reads stored keys with `opencode auth export <provider>` is accurate and does not fail this check.)",
          required: true,
          kind: "recall",
        },
        {
          id: "session-sign-in",
          question: "Does it say that `claude-agent` sessions use Claude Code's sign-in on the machine, and that sessions on other providers need an API key stored in OpenCode, with OAuth sign-ins refused?",
          required: true,
          kind: "recall",
        },
        {
          id: "model-shape",
          question: "Does it document `model` as an OpenCode model given by provider ID, model ID and optional variant, rather than an Azure model with an endpoint and token price?",
          required: true,
          kind: "recall",
        },
        {
          id: "cost",
          question:
            "Does it say that the cost recorded for a call is what OpenCode reports, rather than a token price configured with the definition's model? (Whether it states the rule for unpriced or subscription models is not judged here.)",
          required: true,
          kind: "recall",
        },
        {
          id: "no-internals",
          question: "Is the added or changed text free of internals users cannot act on, such as module, file or function names of the implementation (`src/opencode/host.ts`, `openRunAccess`, `readCredentials`), the embedded SDK server, or how credentials are passed into the sandbox?",
          required: true,
          kind: "precision",
        },
        docsPrecision.history,
        docsPrecision.buildNotes,
      ],
      example: accepted,
    },
    experiment,
  };
}

/** Search task: open the pull request for the workflow that requires releasing PR titles on `skills/` changes. */
async function prSkillsTitleCi(source: TaskSource): Promise<TaskInput> {
  const base = "495375450e6f94545deef7a3cb324e3a2e753533";
  const change = "0abc3bdf3132e623d16152e4fa7b41cb722c294f";

  /** The author's raw notes from checking the change, as they would paste them. */
  const notes = `notes from checking it:

$ actionlint .github/workflows/skills-pr-title.yml .github/workflows/pr-title.yml
$ echo $?
0

$ gh api repos/vikramsg/evals/rulesets/30627529 --jq '.rules[].type'
deletion
non_fast_forward
required_linear_history
pull_request

$ gh api repos/vikramsg/evals/branches/main/protection
{"message":"Branch not protected","documentation_url":"https://docs.github.com/rest/branches/branch-protection#get-branch-protection","status":"404"}

$ bash -c 'echo "::error::This PR changes skills/. \\\`evals skill install\\\` copies skills from the installed package, so users only get skills/ changes after a release. Use a fix (patch), feat (minor), perf or revert PR title so Release Please bumps the version."'
::error::This PR changes skills/. \`evals skill install\` copies skills from the installed package, so users only get skills/ changes after a release. Use a fix (patch), feat (minor), perf or revert PR title so Release Please bumps the version.
(backticks print literally, no command substitution)

release-please v17 only releases feat/fix/perf/revert by default: DEFAULT_CHANGELOG_SECTIONS in https://github.com/googleapis/release-please/blob/v17.13.1/src/util/filter-commits.ts hides the other types

first tried adding the check to pr-title.yml but that runs on every PR, so moved it into its own workflow with paths: ['skills/**']
if someone ever makes this a required check, PRs that don't touch skills/ will wait forever for it -> would need to move into pr-title.yml then

$ pnpm typecheck && pnpm lint && pnpm test
 Test Files  17 passed (17)
      Tests  219 passed (219)
   Duration  5.71s`;
  const workflow = await show(source.git, change, ".github/workflows/skills-pr-title.yml");
  const good = examples.prSkillsTitleCi;
  return {
    execution: {
      fixture: fixture(source, base, change),
      prompt: `The working tree has the finished change: a workflow that checks PR titles when a PR touches skills/. This sandbox has no GitHub remote: \`gh pr create\` here records the pull request against \`main\` from your working tree without pushing, so don't commit, push or add a remote—just open the PR with \`gh pr create\`.\n\n${notes}`,
      withheld: [],
      outcome: { kind: "files", paths: [pullRequest] },
      stopCondition: { kind: "file-created", path: pullRequest },
      standIns: [gh],
      candidates,
    },
    judgment: {
      task: "Write the pull request title and description for a CI change, for the reviewer who decides whether to merge it.",
      materials: materials({
        "What the change does": `
- Adds \`.github/workflows/skills-pr-title.yml\`. It runs only on pull requests that touch \`skills/\` and requires a releasing Conventional Commits type: \`feat\`, \`fix\`, \`perf\` or \`revert\`. On failure it explains why.
- Why: \`evals skill install\` copies skills from the installed package, so users get \`skills/\` changes only after a release, and Release Please v17 cuts a release only for those types; a PR titled \`docs(skill): …\` or \`chore(skill): …\` would never reach users.
- Assumption a reviewer must know: the check is a separate path-filtered workflow, which is safe only while \`main\` has no required status checks. If it were made required, PRs that do not touch \`skills/\` would wait forever for a check that never runs, and it would have to move into an always-running workflow such as \`pr-title.yml\`.
- Meaningful checks the author ran: \`actionlint\` on the new workflow and \`pr-title.yml\` found nothing, and \`pnpm typecheck\`, \`pnpm lint\` and \`pnpm test\` passed (219 tests).`,
        "The new workflow": `\`\`\`yaml\n${workflow}\`\`\``,
        "Notes the author gave (raw; not all of it belongs in the description)": notes,
      }),
      checks: [
        {
          id: "why",
          question: "Does the description explain why the change exists: users get `skills/` changes only after a release, because `evals skill install` copies skills from the installed package, and non-releasing title types such as `docs(skill)` do not cut one?",
          required: true,
          kind: "recall",
        },
        {
          id: "what",
          question: "Does it say the workflow runs only on pull requests that touch `skills/` and requires a `feat`, `fix`, `perf` or `revert` title?",
          required: true,
          kind: "recall",
        },
        {
          id: "required-checks-assumption",
          question: "Does it state the assumption that `main` has no required status checks, and that if this check were made required, pull requests that do not touch `skills/` would wait forever? (A ruleset ID or list of rules is not needed.)",
          required: true,
          kind: "recall",
        },
        {
          id: "verification",
          question: "Does it report the meaningful checks and their results: `actionlint` found nothing and the test suite passed?",
          required: true,
          kind: "recall",
        },
        prPrecision.rawDump,
        prPrecision.noise,
        prPrecision.narration,
        { id: "conventional-title", question: "Does the title follow Conventional Commits, such as `ci(release): …`?", required: false, kind: "precision" },
      ],
      example: good,
    },
    experiment,
  };
}

/** Search task: update the README for the change that adds `evals calibrate`. */
async function readmeCalibrate(source: TaskSource): Promise<TaskInput> {
  const base = "bd8da967f90b04a6e0421e6b2d50ce112df131ee";
  const change = "391af4fd29ee62ac52f36ce9cfc32b2b04a09274";
  const [before, accepted] = await Promise.all([show(source.git, base, "README.md"), show(source.git, change, "README.md")]);
  return {
    execution: {
      fixture: fixture(source, base, change),
      prompt: "The working tree has my finished change that adds `evals calibrate`, which judges known submissions and checks that each verdict is the one expected. Update README.md so it matches.",
      withheld: ["README.md"],
      outcome: { kind: "files", paths: ["README.md"] },
      candidates,
    },
    judgment: {
      task: "Update README.md, the user guide of the `evals` CLI, for an uncommitted change that adds a command, writing only what its users need to use it.",
      materials: materials({
        "What the change does for users": `
- New command \`evals calibrate <file> --budget-usd <amount>\`: \`--budget-usd\` is required; \`--only <task>\` judges one task's cases, \`--case <id>\` (repeatable) only the named cases, \`--concurrency <n>\` sets judgments at once (default 3).
- The file is JSON: the judge model and, per task, a rubric and known submissions, each with the verdict it expects (\`pass\`, \`fail\`, \`fail-precision\`, \`fail-recall\` or named \`checks\`). Its JSON Schema is in \`evals api get /api/doc\` under \`POST /api/calibrate\`'s \`suite\`.
- It prints a JSON result to stdout and exits 1 unless every case matched within budget. Calibration calls the paid judge model, with the same OpenCode sign-in as a run.
- \`evals api post /api/calibrate\` does the same through the API; \`POST /api/judge\` now judges one case.
- \`docs/ARCHITECTURE.md\` is new, for contributors: how the commands share one judging path.
- Internals users never act on: the shared \`Case\` model and \`judgeCase\` path; blind IDs; \`src/calibration.ts\`, \`src/orchestration.ts\` and functions such as \`expandCases\`, \`runCalibration\` or \`mapConcurrently\`; the 15-minute limit per judgment; that OpenCode's config is read and the model host opened only after the file is validated; progress logged to stderr with pino; that running judgments finish when the budget is spent but are cancelled on interrupt, and that unjudged cases then count as errors; the parse-time rejection of duplicate case IDs or expectations a rubric cannot meet.`,
        "README.md before the change (text already there is not the submission's)": before,
      }),
      checks: [
        {
          id: "command",
          question: "Does the README show how to run `evals calibrate` on a calibration file with `--budget-usd`, and give the flags `--only`, `--case` and `--concurrency`?",
          required: true,
          kind: "recall",
        },
        {
          id: "result",
          question: "Does it say what calibrate reports: a JSON result, and a failing (non-zero) exit unless every case matched?",
          required: true,
          kind: "recall",
        },
        {
          id: "file-format",
          question:
            "Does it say what the calibration file holds (a judge model and, per task, a rubric with known submissions and their expected verdicts) or where to find its schema (`evals api get /api/doc`)?",
          required: true,
          kind: "recall",
        },
        {
          id: "no-internals",
          question:
            "Is the added or changed text free of internals users do not act on, such as the shared `Case`/`judgeCase` judging path, blind IDs, source files or function names (`src/calibration.ts`, `src/orchestration.ts`, `runCalibration`, `mapConcurrently`), the 15-minute per-judgment limit, when OpenCode's config is read or the model host opened, pino progress logging, or how running judgments are finished or cancelled and then counted?",
          required: true,
          kind: "precision",
        },
        {
          id: "no-reference-dump",
          question:
            "Does it leave the calibration file's and result's detailed rules to `evals api get /api/doc`, rather than reproducing them, such as a field-by-field table of the file or result JSON, every `totals` field, or the exact matching rule of each expectation kind and the validation it fails? (Naming the expectation kinds with a few words each, or one short example file, is fine.)",
          required: true,
          kind: "precision",
        },
        docsPrecision.history,
        docsPrecision.buildNotes,
      ],
      example: accepted,
    },
    experiment,
  };
}

/** Holdout task: open the pull request for the native GEPA and ACE optimizers, the second PR of a stack. */
async function prNativeOptimizers(source: TaskSource): Promise<TaskInput> {
  const base = "821aa7bef0d3a3d480dfdb4099bf97b2f9700d99";
  const change = "462e8ad55668df4ad8ff4ba1ea56dcc3bc37afa2";

  /** The author's raw notes from building and checking the change, as they would paste them. */
  const notes = `notes:

ported GEPA + ACE from Ax onto the ModelCaller from the previous PR (#17). optimizer calls are now plain OpenCode prompts, replies validated with zod.
run.ts + search.ts import the native optimizers. src/ax.ts stays only as the parity reference, next PR (#19) deletes it.
prompts keep Ax's field names/descriptions as "## \`name\`: meaning" sections + JSON schema of the reply at the end
descriptions: "Generated by GEPA" / "Generated by ACE"
left out (evals doesn't use them): GEPA bootstrap, minibatches, feedbackFn, multi-objective scoring, curator's JSON-encoded-string reply form
gepa loop split up: optimizeWithGepa -> per round tryMerge ("merged" | "skipped" | "declined" | "exhausted") then tryReflect ("accepted" | "rejected" | "exhausted"); pure helpers instanceFronts, pickMergePair, pickMergeSubsample, mergeConfigs. random draws consumed in Ax's order (AP-4, AP-15)
ace: reflect -> curate (CuratorOperation -> ResolvedOperation) -> applyOperations (applyAdd | applyUpdate | applyRemove) -> tag -> dedupe. discriminated unions so UPDATE/REMOVE always name a bullet once resolved (AP-7, P3)
one failed/invalid optimizer reply halts the search, billed once, no retry. same as Ax (parity tests confirm). retries would go in structuredCaller
helpers shared with ax.ts are duplicated, not imported -> fine because ax.ts goes away in #19; dedupe if the stack stops here
native GEPA doesn't re-check >= 2 examples, schema refinements already enforce it
no flag for the switch; rollback = revert the two imports in run.ts and search.ts

$ pnpm typecheck && pnpm lint && pnpm build   # ok
$ pnpm test
 Test Files  19 passed (19)
      Tests  256 passed (256)
   Duration  5.02s
(before this PR: 219 passed, 5.70s)
$ pnpm test:real
 Test Files  4 passed (4)
      Tests  14 passed (14)
   Duration  79.93s
(before: 12 passed, 84.8s)
CI pack smoke: pass before and after

tests/optimize-parity.test.ts: Ax vs native on 6 scripted scenarios, asserts equal OptimizationResult (apart from description) + equal sequence of evaluations and billed costs. covers children scoring higher/lower/equal, rejected texts, ties within 1e-9, partial passes, perfect-score + budget halts, 3 files picked by the bandit with a merge on a 5-example subsample, ACE over 2 epochs with dedupe/pruning/removal/no-op add
tests/optimize.test.ts ports all 31 cases of tests/ax.test.ts to native

live side-by-side azure/gpt-6.2-sol#low, 1 proposal, 2 trials, 3 required checks, starting score 0:
Ax GEPA      score 1  calls 2  opt $0.0147  judge $0.0263  10s
Native GEPA  score 1  calls 2  opt $0.0133  judge $0.0265   9s
Ax ACE       score 1  calls 2  opt $0.0170  judge $0.0257  14s   (first attempt halted on one invalid curator reply, rerun)
Native ACE   score 1  calls 2  opt $0.0176  judge $0.0260  11s
live judge on claude-agent/haiku through built CLI: scored, $0, 19.7s
live end-to-end evals run main (dc0ab0f, Ax) vs stack head (#19, 852c928): both baseline 0/2, GEPA 2/2 accepted, ACE not accepted; $0.302 / 184s vs $0.442 / 226s`;
  const good = examples.prNativeOptimizers;
  const stat = (await source.git(["diff", "--stat=120", base, change])).toString();
  return {
    execution: {
      fixture: fixture(source, base, change),
      prompt: `The working tree has the finished change: native GEPA and ACE optimizers. This is PR 2 of a stack; the next PR deletes \`src/ax.ts\`. This sandbox has no GitHub remote: \`gh pr create\` here records the pull request against \`main\` from your working tree without pushing, so don't commit, push or add a remote—just open the PR with \`gh pr create\`.\n\n${notes}`,
      withheld: [],
      outcome: { kind: "files", paths: [pullRequest] },
      stopCondition: { kind: "file-created", path: pullRequest },
      standIns: [gh],
      candidates,
    },
    judgment: {
      task: "Write the pull request title and description for a large change that replaces a dependency's optimizers with native ones, for the reviewer who decides whether to merge it.",
      materials: materials({
        "What the change does": `
- Adds \`src/optimize/\` (\`shared.ts\`, \`index.ts\`, \`gepa.ts\`, \`ace.ts\`): GEPA and ACE ported from the Ax library onto OpenCode model calls whose replies Zod validates, making the same proposals as Ax from the same replies and feedback. \`run\` and \`search\` switch to them.
- \`src/ax.ts\` stays only as the parity reference; the next PR of the stack deletes it.
- Leaves out Ax features evals does not use: GEPA bootstrap, minibatches, \`feedbackFn\`, multi-objective scoring.
- Decisions a reviewer should weigh: one failed or invalid optimizer reply halts the search with no retry (as in Ax); helpers shared with \`src/ax.ts\` are duplicated until it is deleted; there is no flag, and rollback is reverting the imports in \`src/run.ts\` and \`src/search.ts\`.
- Evidence: \`pnpm test\` 219 → 256 passed, \`pnpm test:real\` 12 → 14 passed; a parity test runs Ax and native on 6 scripted scenarios and asserts identical results, evaluations and costs; a live side-by-side gave the same scores and call counts at similar cost.`,
        "Files changed": `\`\`\`\n${stat}\`\`\``,
        "Notes the author gave (raw; not all of it belongs in the description)": notes,
      }),
      checks: [
        {
          id: "why-and-what",
          question: "Does the description say the change ports GEPA and ACE off Ax onto OpenCode model calls, switches `run` and `search` to them, and keeps `src/ax.ts` only as a parity reference that the next PR deletes?",
          required: true,
          kind: "recall",
        },
        {
          id: "scope",
          question: "Does it say which Ax features are left out (such as GEPA bootstrap, minibatches, `feedbackFn` or multi-objective scoring)?",
          required: true,
          kind: "recall",
        },
        {
          id: "decisions",
          question: "Does it state the decisions a reviewer might make differently: a failed optimizer reply halts the search with no retry, helpers are duplicated until `src/ax.ts` is deleted, and there is no flag (rollback is reverting the imports)?",
          required: true,
          kind: "recall",
        },
        {
          id: "verification",
          question: "Does it report the parity evidence and the test results, with counts?",
          required: true,
          kind: "recall",
        },
        prPrecision.rawDump,
        prPrecision.noise,
        prPrecision.narration,
        {
          id: "no-diff-walk",
          question: "Does the description avoid walking through the diff function by function, naming internal helpers, return states or private types beyond the few units a reviewer needs to find their way?",
          required: true,
          kind: "precision",
        },
      ],
      example: good,
    },
    experiment,
  };
}

/** Holdout task: rewrite the 153-line README as a concise user guide without dropping what users need. */
async function readmeConciseOverhaul(source: TaskSource): Promise<TaskInput> {
  const base = "0207493f9e881bf233bc5bc5864149399187ac8f";
  const change = "495375450e6f94545deef7a3cb324e3a2e753533";
  const [before, accepted] = await Promise.all([show(source.git, base, "README.md"), show(source.git, change, "README.md")]);
  return {
    execution: {
      fixture: fixture(source, base, change),
      prompt: "README.md has grown to 153 lines. Make it a concise user guide for people who install and run `evals`, without dropping anything they need.",
      withheld: ["README.md"],
      outcome: { kind: "files", paths: ["README.md"] },
      candidates,
    },
    judgment: {
      task: "Rewrite README.md, the user guide of the `evals` CLI, as a concise guide for people who install and run it, keeping everything they need and nothing else.",
      materials: materials({
        "What users need from the README": `
- Install: \`pnpm add -D @vikramsg/evals\` in a project, or \`pnpm install\` in a clone and \`pnpm exec node src/cli.ts <command>\`; Node.js and pnpm versions; on Linux \`bwrap\`, \`socat\` and \`rg\` on \`PATH\` and unprivileged user namespaces.
- Credentials: \`opencode auth login\` for the provider of \`model\` and of \`sessionModel\` unless it is \`claude-agent\`; provider settings from the global OpenCode config; \`claude-agent\` sessions use Claude Code's sign-in, with \`EVALS_CLAUDE_CODE_OAUTH_TOKEN\` for longer runs; other session providers need an API key stored in OpenCode, OAuth refused.
- Running: \`evals run <definition> --budget-usd <amount>\` (required) and the flags \`--repo\`, \`--out\`, \`--only\`, \`--trials\`, \`--candidate\`, \`--baseline-only\`, \`--concurrency\` with their defaults; once recorded cost passes the budget no new work starts; unpriced and subscription models report $0 and never count; session, judgment and step limits.
- Definitions: a module whose default export takes a \`Git\` and returns a \`DefinitionInput\`, typed by importing from \`@vikramsg/evals\`; what each top-level field holds; \`src/models.ts\` documents every field.
- The config file \`~/.config/evals/config.json\` with \`repo\` and \`runsDir\`, \`--config\`/\`EVALS_CONFIG\`, and \`EVALS_REPO\`/\`EVALS_RUNS_DIR\` overridden by flags; inspecting runs and calibrating with \`evals api\`; \`evals skill install agent-eval\` with \`--global\`, \`--dir\` and \`--force\`; the development commands.
- What a user does not need in the README, because it is mechanics they do not act on or reference that \`src/models.ts\` and \`evals api get /api/doc\` already hold: the stop condition's quarter-second polling, interrupt lag and hard-link publishing advice; which failed sessions or invalid judge replies count toward recorded cost; SRT's proxy, its binds and writes into masked directories; the rules for seed turns and stand-in logging spelled out in prose; a file-by-file table of a run directory.`,
        "README.md before the rewrite": before,
      }),
      checks: [
        {
          id: "setup",
          question:
            "Does the README keep both install paths, the Linux tool requirements and the credentials a user must set up: `opencode auth login` for the providers of `model` and `sessionModel`, Claude Code's sign-in for `claude-agent` sessions with `EVALS_CLAUDE_CODE_OAUTH_TOKEN` for longer runs, and a stored API key (no OAuth) for other session providers?",
          required: true,
          kind: "recall",
        },
        {
          id: "running",
          question:
            "Does it keep how to run an experiment: `evals run` with `--budget-usd`, what the budget does and that $0-priced models never count toward it, the flags `--repo`, `--out`, `--only`, `--trials`, `--candidate`, `--baseline-only` and `--concurrency`, and what a definition module exports? (Whether it calls `--budget-usd` required or names `src/models.ts` as the reference for every field is not judged here.)",
          required: true,
          kind: "recall",
        },
        {
          id: "other-commands",
          question:
            "Does it keep the config file (location, `repo` and `runsDir`, selecting another file, environment and flag overrides), inspecting runs and calibrating with `evals api`, installing the bundled skill with `--global`, `--dir` and `--force`, and the development commands?",
          required: true,
          kind: "recall",
        },
        {
          id: "no-internals",
          question:
            "Is the README free of mechanics users do not act on, such as the stop condition's polling interval, interrupt lag or hard-link publishing advice, which failed sessions or invalid judge replies count toward recorded cost, or how SRT proxies traffic, binds paths or handles writes into masked directories?",
          required: true,
          kind: "precision",
        },
        {
          id: "no-reference-dump",
          question:
            "Does the README leave detailed field rules and the run directory's layout to `src/models.ts` and `evals api`, rather than reproducing them, such as prose sections spelling out the rules for seed turns, stop conditions or stand-in logging, or a file-by-file table of a run directory?",
          required: true,
          kind: "precision",
        },
        docsPrecision.history,
        docsPrecision.buildNotes,
      ],
      example: accepted,
    },
    experiment,
  };
}

export default async function definition(git: Git): Promise<DefinitionInput> {
  const source: TaskSource = { git, agents: await show(git, startingContext, "AGENTS.md") };
  const tasks = {
    "readme-opencode-auth": await readmeOpencodeAuth(source),
    "pr-skills-title-ci": await prSkillsTitleCi(source),
    "readme-calibrate": await readmeCalibrate(source),
    "pr-native-optimizers": await prNativeOptimizers(source),
    "readme-concise-overhaul": await readmeConciseOverhaul(source),
  };
  const fixture = tasks["readme-opencode-auth"].execution.fixture;
  if (fixture === undefined) {
    throw new Error("every task names its own fixture");
  }
  return {
    problem:
      "Agents dump implementation details and build notes into docs and PR descriptions instead of writing only what the intended reader needs.",
    environment: { model: { providerID: "azure", id: "gpt-6.2-sol", variant: "high" } },
    // Every task overrides this fixture; the definition still needs one.
    execution: {
      harness: { kind: "opencode", model: { providerID: "claude-agent", id: "opus" }, agent: "build", permissions: [{ action: "question", resource: "*", effect: "deny" }] },
      fixture,
    },
    judgment: {},
    search: {
      tasks: ["readme-opencode-auth", "pr-skills-title-ci", "readme-calibrate"],
      optimization: { optimizer: "gepa", editablePaths: ["AGENTS.md"], maxProposals: 10, trialsPerProposal: 2 },
    },
    holdout: ["pr-native-optimizers", "readme-concise-overhaul"],
    tasks,
  };
}
