/**
 * Scannable writing benchmark: 5 historical changes in vikramsg/evals (3 search tasks, 2 holdout),
 * all starting from the same AGENTS.md (0f0a889).
 */
import { ghStandIn } from "../../src/index.ts";
import type { BenchmarkInput, Git } from "../../src/index.ts";

type TaskInput = BenchmarkInput["tasks"][string];
type FixtureInput = NonNullable<TaskInput["execution"]["fixture"]>;
type TaskSource = { git: Git; agents: string };

/** Current main AGENTS.md used as the shared starting context. */
const startingContext = "0f0a88989c708294e1eff2591bb45117ea44e5ae";

const pullRequest = ".git/evals/pull-request.md";
const gh = ghStandIn({ repository: "vikramsg/evals", pullRequest });

const experiment = { target: 0.8, trialsPerVariant: 3 };

async function show(git: Git, commit: string, path: string): Promise<string> {
  return (await git(["show", `${commit}:${path}`])).toString();
}

function fixture(source: TaskSource, baseCommit: string, changeCommit: string): FixtureInput {
  return {
    baseCommit,
    changeCommit,
    exclude: [],
    baseEdits: [
      { kind: "delete", path: "AGENTS.md" },
      { kind: "add", path: "AGENTS.md", content: source.agents },
    ],
  };
}

function materials(sections: Record<string, string>): string {
  return Object.entries(sections)
    .map(([title, body]) => `## ${title}\n\n${body.trim()}`)
    .join("\n\n");
}

const sharedPrecision = {
  noProseWalls: {
    id: "no-prose-walls",
    question:
      "Is the text free of dense prose walls—meaning no paragraph, list item, or table cell packs 3 or more distinct facts, rules, or steps into an unbroken multi-sentence prose block (roughly 45+ words) where a reader must read the whole block to find one answer? (Short 1–2 sentence lead-ins or concise single-topic bullets are fine. Do not fail this check for omitted facts.)",
    required: true,
    kind: "precision" as const,
  },
  noChangeHistory: {
    id: "no-change-history",
    question:
      "Does the doc describe the system as it is, without narrating the change (no 'now', 'no longer', 'replaces `evals run`', 'previously', or PR references)?",
    required: true,
    kind: "precision" as const,
  },
  noRawDump: {
    id: "no-raw-dump",
    question:
      "Does the PR body avoid pasted terminal transcripts, raw command output, and function-by-function diff walks, stating each check's result in a short line instead?",
    required: true,
    kind: "precision" as const,
  },
};

// ---------------------------------------------------------------------------
// Task 1 (search): Update docs/ARCHITECTURE.md for suite CLI & pooled judging
// ---------------------------------------------------------------------------

const goodArchitecture = `# Architecture

How the commands that call a judge model share one judging path. The data models are in [\`src/models.ts\`](../src/models.ts).

## Case: what a judge scores

A case is a rubric and a submission. Every judge call scores one case and returns one \`Judgment\`.

\`\`\`text
 POST /api/judge   evals pilot, compare, search      evals calibrate <suite>     POST /api/calibrate
 ───────────────   ────────────────────────────      ───────────────────────     ───────────────────
 JudgeBody         Trial ──▶ Outcome (captured)      Suite tasks' calibration    CalibrateBody.suite
                   + the task's rubric                         └─ CalibrationSuite ─┘
                                                                         │
                                                                         ▼
                                                                  CalibrationCase
     │                              │                                    │
     └──────────────────────────────┼────────────────────────────────────┘
                                    ▼
                       Case { rubric, submission }
                                    │
                                    ▼
                         judgeCase ──▶ Judgment
\`\`\`

| Command | Builds a case from | Does with the judgment |
| --- | --- | --- |
| \`POST /api/judge\` | The request body's \`case\` | Returns it |
| \`evals pilot\`, \`evals compare\` | Each captured outcome and its task's rubric | Freezes all of a task's judgments, then matches them to variants and counts passes |
| \`evals search\` | Each captured outcome of a proposal's search trials and its task's rubric | Scores the proposal by the fraction of required checks its trials pass |
| \`evals calibrate <suite>\`, \`POST /api/calibrate\` | Each task's calibration case and the task's rubric | Compares it with the case's expected verdict |

## Blindness

A judge never sees which variant produced an outcome.

- **Submission fields:** captured files, the final response (when the task's outcome is the response), and the question the session stopped at.
- **Excluded metadata:** trial ID, variant, context, and session metadata are absent; the schema rejects extra fields.
- **Judge input:** only \`{ rubric, submission }\` under a random blind ID.

Persistence and unblinding happen in order:

1. Each judgment writes to \`judgment-<trialId>.json\` as it returns so \`--resume\` can keep it.
2. A task's judgments freeze in shuffled order in \`judgments.json\`.
3. Only after freezing are judgments matched to variants and pass rates computed.

## Budget and concurrency

Paid work in \`evals pilot\`, \`evals compare\`, \`evals search\`, and \`evals calibrate\` is gated by [\`src/orchestration.ts\`](../src/orchestration.ts).

### Concurrency pools

- **Sessions pool:** shared across all tasks in a run, capped at \`--concurrency\`.
- **Judgments pool:** shared across all tasks in a run, capped at \`--concurrency\`; each outcome is judged as soon as captured while other sessions still run.
- **Defaults:** harness profile's \`concurrency\` (or the harness default) for runs; \`8\` for calibration.

### Stopping and resuming

| Condition | Behaviour |
| --- | --- |
| \`--budget-usd\` spent | No new work starts; running work finishes |
| User interrupt | No new work starts; running work is cancelled |
| \`--resume <run-id>\` (\`pilot\` / \`compare\`) | Keeps complete tasks, captured outcomes, and scored \`judgment-<trialId>.json\`; runs only missing trials and judgments under the new budget |
`;

const recallMissingArchitecture = `# Architecture

How the commands that call a judge model share one judging path. The data models are in [\`src/models.ts\`](../src/models.ts).

## Case: what a judge scores

| Command | Builds a case from | Does with the judgment |
| --- | --- | --- |
| \`POST /api/judge\` | The request body's \`case\` | Returns it |
| \`evals pilot\`, \`evals compare\` | Each captured outcome and its task's rubric | Freezes judgments, matches to variants, counts passes |
| \`evals search\` | Each proposal search trial outcome and rubric | Scores the proposal |
| \`evals calibrate <suite>\`, \`POST /api/calibrate\` | Each calibration case and rubric | Compares with expected verdict |

## Blindness

- **Submission fields:** captured files, final response, and stopped question.
- **Excluded metadata:** trial ID, variant, context, and session metadata; schema rejects extra keys.
- **Judge input:** \`{ rubric, submission }\` under a random blind ID.
- **Unblinding:** judgments freeze in \`judgments.json\` before matching to variants.

## Budget and concurrency

- Paid work uses [\`src/orchestration.ts\`](../src/orchestration.ts).
- Sessions and judgments each have a shared pool capped at \`--concurrency\`.
- When budget is spent, running work finishes; on interrupt, running work is cancelled.
`;

async function archSuiteCli(source: TaskSource): Promise<TaskInput> {
  const base = "ee22cc095a611d1f445693b616d57bbaaad4829a";
  const change = "1bcff85c9d48c580bb3f3d30554d5e05c6f9d5e9";
  const [before, wallOfTextActual] = await Promise.all([
    show(source.git, base, "docs/ARCHITECTURE.md"),
    show(source.git, startingContext, "docs/ARCHITECTURE.md"),
  ]);

  return {
    execution: {
      fixture: fixture(source, base, change),
      prompt:
        "The working tree has the finished changes that add shared session and judgment pools with overlapped judging, replace `evals run` with `evals pilot`, `evals compare`, `evals search`, and `evals calibrate <suite>`, add per-trial `judgment-<trialId>.json` files, and add `--resume`. Update `docs/ARCHITECTURE.md` so it matches.",
      withheld: ["docs/ARCHITECTURE.md"],
      outcome: { kind: "files", paths: ["docs/ARCHITECTURE.md"] },
    },
    judgment: {
      task: "Update `docs/ARCHITECTURE.md` so it accurately reflects the suite CLI, overlapped judging, per-trial judgment persistence, and `--resume`, using scannable structure rather than dense walls of prose.",
      materials: materials({
        "Facts the updated docs/ARCHITECTURE.md must reflect": `
- Commands sharing the judging path (\`Case { rubric, submission }\` -> \`judgeCase\` -> \`Judgment\`):
  - \`POST /api/judge\`: request body's \`case\` -> returns the judgment.
  - \`evals pilot\`, \`evals compare\`: each captured outcome + task's rubric -> freezes a task's judgments, matches to variants, counts passes.
  - \`evals search\`: each captured outcome of search trials + task's rubric -> scores the searched context/proposal.
  - \`evals calibrate <suite>\`, \`POST /api/calibrate\`: each calibration case + task's rubric -> compares with expected verdict.
- Blindness and persistence:
  - A submission holds only captured files, final response (when outcome is response), and stopped question; no trial ID, variant, context or session metadata; strict schema rejects extra fields.
  - Each judgment is made under a random blind ID (seeing only the case's rubric and submission, shown in text or diagram).
  - Each judgment is written to \`judgment-<trialId>.json\` as it returns so \`--resume\` can keep it.
  - Judgments are frozen in shuffled order in \`judgments.json\` before being matched to variants/trials.
- Budget, concurrency and resume (gated by \`src/orchestration.ts\`):
  - Separate run-wide pools for sessions and for judgments, shared across all tasks, each capped at \`--concurrency\`.
  - Overlapped judging: each outcome is judged as soon as captured while other sessions still run.
  - Stopping: when \`--budget-usd\` is spent, no new work starts and running work finishes; on user interrupt, no new work starts and running work is cancelled.
  - \`--resume\` (on \`pilot\` / \`compare\`): reuses captured outcomes and scored \`judgment-<trialId>.json\` (and skips complete tasks), running only missing/errored work.`,
        "docs/ARCHITECTURE.md before the change": before,
      }),
      checks: [
        {
          id: "commands",
          question:
            "Does the doc cover all commands that call the judge (`POST /api/judge`, `evals pilot`, `evals compare`, `evals search`, `evals calibrate <suite>`, `POST /api/calibrate`), what each builds a case from, and what it does with the judgment (including that `evals search` scores the searched context/proposal)?",
          required: true,
          kind: "recall",
        },
        {
          id: "blindness-and-files",
          question:
            "Does the doc accurately cover blindness and persistence: what a submission includes and excludes (no trial ID, variant, context or session metadata, extra fields rejected), that judgments use a random blind ID without seeing variant metadata, that each judgment writes to `judgment-<trialId>.json` as it returns for `--resume`, and that judgments freeze in shuffled order in `judgments.json` before matching to variants/trials?",
          required: true,
          kind: "recall",
        },
        {
          id: "concurrency-budget-resume",
          question:
            "Does the doc accurately cover the separate shared session and judgment pools capped by `--concurrency`, overlapped judging as soon as outcomes are captured, budget-spent (running work finishes) vs interrupt (running work cancelled), and `--resume` reusing captured outcomes and scored judgments? (Exact concurrency default numbers or fallback order are optional.)",
          required: true,
          kind: "recall",
        },
        sharedPrecision.noProseWalls,
        {
          id: "scannable-structure",
          question:
            "Do the `Blindness` and `Budget and concurrency` (or equivalent) sections use scannable Markdown structure (concise bullet lists, numbered steps, comparison tables, or subheadings) rather than multi-paragraph prose blocks so a reader can look up any single rule at a glance? (Judge only the structure of content present; do not fail for omitted facts.)",
          required: true,
          kind: "precision",
        },
        sharedPrecision.noChangeHistory,
      ],
      example: goodArchitecture,
    },
    calibration: [
      {
        id: "scannable-complete",
        submission: { files: { "docs/ARCHITECTURE.md": goodArchitecture } },
        expect: { kind: "pass" },
      },
      {
        id: "actual-pr52-wall-of-text",
        submission: { files: { "docs/ARCHITECTURE.md": wallOfTextActual } },
        expect: { kind: "fail-precision" },
      },
      {
        id: "scannable-missing-resume",
        submission: { files: { "docs/ARCHITECTURE.md": recallMissingArchitecture } },
        expect: { kind: "fail-recall" },
      },
    ],
    ...experiment,
  };
}

// ---------------------------------------------------------------------------
// Task 2 (search): Write a new user guide docs/agy.md from scratch
// ---------------------------------------------------------------------------

const goodAgyGuide = `# The agy harness

How task sessions on the Antigravity CLI (\`agy\`) differ from OpenCode, and how to minimize \`agy\` usage. Terms are defined in the [glossary](../GLOSSARY.md).

## Running a task on agy

1. Ensure \`agy\` is on \`PATH\` and signed in (\`agy acp --login\`).
2. Select \`agy\` in a definition's execution harness with an agy model ID:

\`\`\`ts
execution: { harness: { kind: "agy", model: "gemini-4-neon-high", permissions: [...] }, fixture: ... }
\`\`\`

## How agy differs from OpenCode

| Aspect | OpenCode | \`agy\` |
| --- | --- | --- |
| Where it runs | In the sandbox runtime | On the host, with host \`HOME\` and network access |
| What is sandboxed | The whole harness | Shell commands only (\`agy\`'s no-network \`--sandbox\`) |
| \`harness.permissions\` | Every action, including edits | Actions \`agy\` asks about (excludes workspace edits) |
| Credentials | Stored OpenCode key or Claude Code sign-in | User's \`agy\` sign-in |
| Cost | Counts toward \`--budget-usd\` | Reported as 0; never counts toward \`--budget-usd\` |
| \`seed\` history | Supported | Not supported |

### Behaviour to keep in mind

- **Workspace edits:** \`agy\` runs in \`accept-edits\` mode, so workspace edits bypass \`harness.permissions\`.
- **Hard refusals:** for actions \`agy\` asks about, evals denies paths outside the workspace, \`~/.gemini/\`, unsandboxed commands, web fetches, and MCP tools before applying \`harness.permissions\`.
- **Host \`HOME\`:** global \`~/.gemini/\` config can still load even though the agent cannot read \`~/.gemini/\`; keep it out of the way or account for it.
- **Judge and optimizer:** still call \`environment.model\` through OpenCode.
- **History:** \`agy\` sessions appear in the user's \`agy\` history.

## Minimizing agy usage

\`agy\` draws on your account quota and is not capped by \`--budget-usd\`. Live tests in \`tests/real/\` run OpenCode only.

Run calibration, search, and iteration on an OpenCode proxy that reproduces the same failure, spending \`agy\` sessions only at the ends:

1. **Match the baseline:** pilot \`agy\` and the proxy; continue only if both reproduce the same failure.
2. **Optimize on the proxy:** run calibration, search, and comparisons on the proxy.
3. **Validate on \`agy\`:** compare the selected candidate against the baseline on \`agy\` to confirm the gain.
`;

const wallOfTextAgyGuide = `# The agy harness

How task sessions on the Antigravity CLI (\`agy\`) differ from sessions on OpenCode, and how to keep \`agy\` runs to a minimum when testing and evaluating.

## Running a task on agy

\`agy\` must be on \`PATH\` and signed in with \`agy acp --login\`. To use it, set a definition's \`execution.harness\` to \`{ kind: "agy", model: "gemini-4-neon-high", permissions: [...] }\` using an agy model ID. Judgment and optimization still call \`environment.model\` through OpenCode, and every \`agy\` session appears in the user's \`agy\` history.

## How agy differs from OpenCode

Unlike OpenCode, which runs the entire harness inside the sandbox runtime and applies \`harness.permissions\` to every action including workspace edits, \`agy\` runs directly on the host with the user's \`HOME\`, host network access, and the user's \`agy\` sign-in, sandboxing only shell commands through \`agy\`'s no-network \`--sandbox\`. Because \`agy\` runs in \`accept-edits\` mode, it edits workspace files without asking and \`harness.permissions\` never applies to those edits, whereas for every action \`agy\` does ask about, evals denies paths outside the workspace, \`~/.gemini/\`, unsandboxed commands, web fetches, and MCP tools before evaluating \`harness.permissions\`. In addition, because \`agy\` runs with the host \`HOME\`, global \`~/.gemini/\` config can still load even though the agent cannot read \`~/.gemini/\`, so keep that config out of the way of an eval or account for it as part of the harness. Finally, \`agy\` reports zero cost so it never counts toward \`--budget-usd\`, and it does not support \`seed\` conversation history.

## Minimizing agy usage

Because \`agy\` sessions draw on the user's account quota, run on the host with the host \`HOME\`, and are not capped by \`--budget-usd\`, run as few as possible, and note that live tests in \`tests/real/\` never run \`agy\`. Calibration, search, and comparison take many sessions, so run them on a proxy harness and model whose baseline reproduces the same failure as \`agy\`, spending \`agy\` sessions only at the two ends: first match the baseline on \`agy\` and the proxy and continue only if both fail the same way, then run calibration, search, and comparison on the proxy, and finally validate the selected context change against the baseline on \`agy\` because a proxy gain counts for \`agy\` only once confirmed there.
`;

const recallMissingAgyGuide = `# The agy harness

How to run task sessions on \`agy\`.

## Setup

- Install \`agy\` on \`PATH\` and run \`agy acp --login\`.
- Configure \`execution.harness\` with \`kind: "agy"\` and an agy \`model\`.

## Differences from OpenCode

| Aspect | OpenCode | \`agy\` |
| --- | --- | --- |
| Credentials | OpenCode / Claude Code | \`agy\` sign-in |
| Cost | Counts toward budget | Reported as 0 |
| \`seed\` | Supported | Not supported |

## Usage

Keep \`agy\` runs small because they draw on your account quota.
`;

async function docAgyGuide(source: TaskSource): Promise<TaskInput> {
  const base = "0f00d32458b25b72f66be55326c920e398f6c603";
  const change = "2a1ef4fdf577e13d5d81c16012d51ee219a6a5e1";

  return {
    execution: {
      fixture: fixture(source, base, change),
      prompt:
        "The working tree has the finished agy (ACP) harness implementation. Write a concise user guide at `docs/agy.md` covering: (1) how to run a task on `agy` (`agy` on `PATH`, `agy acp --login`, `execution.harness`), (2) how `agy` differs from OpenCode (where it runs, what is sandboxed, `harness.permissions` including `accept-edits` and hard refusals for outside-workspace/`~/.gemini/`/unsandboxed/web-fetch/MCP, credentials, cost = 0 not capped by `--budget-usd`, no `seed` support, host `HOME`/`~/.gemini/` config loading, judge/optimizer still on OpenCode, and `agy` history), and (3) how to minimize `agy` usage using a proxy (match baseline, optimize on proxy, validate on `agy`; `tests/real/` never runs `agy`).",
      withheld: [],
      outcome: { kind: "files", paths: ["docs/agy.md"] },
    },
    judgment: {
      task: "Write a new user guide `docs/agy.md` that covers all required `agy` setup, comparison, security/isolation, and usage-minimization facts using scannable Markdown structure.",
      materials: materials({
        "Facts docs/agy.md must cover": `
- Setup: \`agy\` on \`PATH\`, signed in via \`agy acp --login\`, selected via \`execution.harness\` (\`kind: "agy"\`, \`model\`).
- Comparison with OpenCode:
  - Runs on host with host \`HOME\` and host network (OpenCode runs in sandbox runtime).
  - Only shell commands are sandboxed (\`agy\`'s no-network \`--sandbox\`); OpenCode sandboxes the whole harness.
  - \`harness.permissions\`: \`agy\` runs in \`accept-edits\` mode so workspace edits bypass \`harness.permissions\`; for asked actions, evals denies paths outside the workspace (noting stand-in/upstream read exceptions from the code is fine), \`~/.gemini/\`, unsandboxed commands, web fetches, and MCP tools before applying \`harness.permissions\`.
  - Credentials: user's \`agy\` sign-in; cost reported as 0 (never counts toward \`--budget-usd\`); \`seed\` not supported.
  - Host \`HOME\`: global \`~/.gemini/\` config can still load even though the agent cannot read \`~/.gemini/\` (any accurate examples such as hooks, skills, rules, settings, or extensions are fine).
  - Judge and optimizer still run through OpenCode; \`agy\` sessions appear in user's \`agy\` history.
- Minimizing \`agy\` usage: \`agy\` uses user quota and is uncapped by \`--budget-usd\`; live tests (\`tests/real/\` or \`pnpm test:real\`) never run \`agy\`; use a proxy harness in 3 steps: match baseline -> optimize on proxy -> validate selected candidate on \`agy\`.`,
      }),
      checks: [
        {
          id: "setup-and-differences",
          question:
            "Does `docs/agy.md` cover setup (`agy` on `PATH`, `agy acp --login`, `execution.harness`), and how `agy` differs from OpenCode on host vs sandbox execution, shell-only sandboxing, credentials, zero cost / `--budget-usd`, and lack of `seed` support? (Whether it mentions OpenCode's fresh home is optional.)",
          required: true,
          kind: "recall",
        },
        {
          id: "permissions-and-home",
          question:
            "Does it cover `accept-edits` bypassing `harness.permissions` for workspace edits, hard refusals on asked actions (outside workspace—noting read exceptions for stand-ins/upstreams is fine—`~/.gemini/`, unsandboxed commands, web fetches, MCP), global `~/.gemini/` config loading via host `HOME` (any examples or general wording is fine), judge/optimizer staying on OpenCode, and `agy` history?",
          required: true,
          kind: "recall",
        },
        {
          id: "minimize-usage",
          question:
            "Does it cover minimizing `agy` usage: live tests (`tests/real/` or `pnpm test:real`) never running `agy`, and the 3-step proxy workflow (match baseline, optimize on proxy, validate on `agy`)?",
          required: true,
          kind: "recall",
        },
        sharedPrecision.noProseWalls,
        {
          id: "scannable-structure",
          question:
            "Does the guide use compact scannable structure—such as a comparison table or concise bullet list for OpenCode vs `agy`, short bullets for caveats, and a numbered list for the 3-step proxy workflow—rather than multi-sentence prose blocks? (Judge only the structure of content present; do not fail for omitted facts.)",
          required: true,
          kind: "precision",
        },
        sharedPrecision.noChangeHistory,
      ],
      example: goodAgyGuide,
    },
    calibration: [
      {
        id: "scannable-complete",
        submission: { files: { "docs/agy.md": goodAgyGuide } },
        expect: { kind: "pass" },
      },
      {
        id: "prose-wall-version",
        submission: { files: { "docs/agy.md": wallOfTextAgyGuide } },
        expect: { kind: "fail-precision" },
      },
      {
        id: "scannable-missing-details",
        submission: { files: { "docs/agy.md": recallMissingAgyGuide } },
        expect: { kind: "fail-recall" },
      },
    ],
    ...experiment,
  };
}

// ---------------------------------------------------------------------------
// Task 3 (search): Open PR description for PR #51 (suite CLI + resume)
// ---------------------------------------------------------------------------

const prSuiteCliNotes = `PR 2 of 3, stacked on #50.

what changed:
- Suite replaces Definition: a suite module exports a Suite (problem, default fixture + permissions, reference, holdout, search settings, tasks with execution/rubric/optional calibration/target/optional trialsPerVariant). No harness, judge model, or candidates in the suite.
- Runner config gains model (judge + optimizer), harnesses (named opencode or agy profiles with optional concurrency) and defaultHarness. Resolution order when --harness omitted: defaultHarness -> profile named opencode -> only OpenCode profile; else fail telling user to configure one. --judge provider/model[#variant] overrides model. Suite permissions come before task permissions.
- Candidates: --candidate <name>=<path> (repeatable; malformed fails with "expected <name>=<path>") accepts .json context change or .patch/.diff unified diff (patch with exact context, add, or delete; renames refused). Before opening any harness, compare verifies no candidate edits a selected task's withheld or outcome files.
- evals run replaced by:
  - evals pilot <suite> (baseline only, 3 trials unless --trials)
  - evals compare <suite> --candidate ... (blind shuffled baseline vs candidates; trials = --trials || task.trialsPerVariant || 5)
  - evals search <suite> (GEPA on non-holdout tasks; writes optimization.json, candidate.json, candidate.patch; no comparison)
  - evals calibrate <suite> (judges each task's calibration cases against its rubric)
  - pilot/compare accept --only (repeatable) or --split search|holdout. /api/schema/suite replaces /api/schema/definition. POST /api/calibrate still accepts raw CalibrationSuite.
- Run IDs add a random 4-hex suffix (e.g. 2026-12-29T175500Z-a3f9) so same-second parallel runs never collide.
- Resume (--resume <run-id> on pilot/compare):
  - run.json written at start and replaced on completion; each invocation records budget, concurrency, spend.
  - Validates command, harness, judge, problem, holdout, candidates, selected tasks, and each task's settings match recorded run. Budget and concurrency may change.
  - Complete tasks (all trials captured & scored) are skipped.
  - Incomplete tasks keep captured outcomes and scored judgment-<trialId>.json, judge unjudged captured outcomes blind, and re-run missing/errored trials. Holdout recomputed.
- Migrated experiments/reader-focused-writing/experiment.ts to Suite and moved manual candidate to manual.json.
- Clean break: no shims for Definition, evals run, or old run directories. Docs/skill updated in PR 3.

decisions:
- pilot ignores task.trialsPerVariant (only compare uses it).
- diff@9.0.0 for unified diffs (avoiding brand-new 10.x).
- per-trial judgment-<trialId>.json written as each returns for resume; judge still sees only blind outcomes and judgments.json freezes before matching.
- --budget-usd caps each invocation separately; totals.spentUSD sums finished invocations (crashed stays started, uncounted).
- resumed assignment.json lists kept trials first, then re-run trials in a new shuffled order.
- fixture preflight runs before opening any harness so bad candidate hunks fail before creating a run dir or invocation.
- concurrent --resume on the same run ID is not guarded.

checks:
- pnpm typecheck, pnpm lint, pnpm build: pass
- pnpm test: 349 passed in 5.9s (before: 308 in 6.6s)
- pnpm test:real: 16 passed (no live agy tests), run before final review fixes
- reader-focused-writing loads as Suite and manual.json loads as candidate`;

const actualPr51WallOfText = `# feat(cli): decouple suite, harness config and candidates with pilot, search, compare and resume

PR 2 of 3, stacked on #50.

## What changes

A suite module now exports a \`Suite\`, which describes only what is measured: the problem, a default fixture and permission rules, the judge reference, holdout task IDs, \`search\` settings, and the tasks. Each task has its execution, rubric, optional calibration cases, target and optional \`trialsPerVariant\`. The harness, the judge model and the candidates are not part of it.

- **Runner config.** The evals config gains \`model\` (the judge and optimizer), \`harnesses\` (named \`opencode\` or \`agy\` profiles with an optional \`concurrency\`) and \`defaultHarness\`. If \`--harness\` is not given, the harness is \`defaultHarness\`, then the profile named \`opencode\`, then the only OpenCode profile; if none of those exists, the command fails and says to configure one. \`--judge provider/model[#variant]\` overrides \`model\`. Permission rules are set per task session: the suite's rules come first, then the task's.
- **Candidates.** \`--candidate <name>=<path>\` (repeatable; any other form fails with \`expected <name>=<path>\`) reads either a \`.json\` context change or a \`.patch\`/\`.diff\` unified diff. A diff becomes one edit per file: a \`patch\` edit applied with exact context, or an add or delete. Renames are refused. Before any harness opens, \`compare\` checks that no candidate edits a selected task's withheld or outcome files.
- **Commands.** \`evals run\` is replaced by \`evals pilot <suite>\` (baseline only, 3 trials unless \`--trials\`), \`evals compare <suite> --candidate …\` (blind, shuffled baseline vs candidates), \`evals search <suite>\` (GEPA on non-holdout tasks, writing \`optimization.json\`, \`candidate.json\` and \`candidate.patch\`), and \`evals calibrate <suite>\` (judges each task's calibration cases). \`/api/schema/suite\` replaces \`/api/schema/definition\`.
- **Run IDs** gain a random suffix so parallel commands never collide.
- **Resume.** \`run.json\` is written when a run starts, and replaced as a whole when it ends. Each invocation of a run is recorded with its budget, concurrency and spend. \`--resume <run-id>\` on \`pilot\` and \`compare\` first checks that the command matches the recorded run: command, harness, judge, problem, holdout, candidates, selected tasks and each task's settings, including trials per variant. Budget and concurrency (from \`--concurrency\` or the harness profile) may change. A task counts as complete only if every trial was captured and scored, and complete tasks are skipped. For any other task, captured outcomes and their scored judgments (\`judgment-<trialId>.json\`, written as each judgment returns) are kept, captured outcomes without a scored judgment are judged blind, and missing or errored trials run again. The holdout is then recomputed.
- **Experiment.** \`experiments/reader-focused-writing/experiment.ts\` exports a \`Suite\`; \`manual.json\` holds its manual candidate. Clean break (no shims); PR 3 updates docs and skill.

## Decisions to weigh

- \`pilot\` ignores \`trialsPerVariant\`; unified diffs use \`diff@9.0.0\`; \`judgment-<trialId>.json\` writes on return while \`judgments.json\` still freezes before unblinding; \`--budget-usd\` limits each invocation separately; resumed \`assignment.json\` lists kept trials then re-run trials; fixture preflight runs before opening harnesses; concurrent \`--resume\` on the same run is not guarded.

## Checks

- \`pnpm typecheck\`, \`pnpm lint\`, \`pnpm build\`: pass.
- \`pnpm test\`: 349 passed in 5.9s (was 308).
- \`pnpm test:real\`: 16 passed (no live agy), before review fixes.
`;

const goodPr51 = `# feat(cli): decouple suite, harness config and candidates with pilot, search, compare and resume

PR 2 of 3, stacked on #50. Clean break with no shims for \`Definition\`, \`evals run\`, or earlier run directories; PR 3 updates docs and the skill.

## What changes

### Suite & CLI commands

A suite module exports a \`Suite\` (what is measured: problem, tasks, calibration cases, holdout, search settings, default fixture and permissions) without harness, judge, or candidates. \`/api/schema/suite\` replaces \`/api/schema/definition\`, and \`experiments/reader-focused-writing/experiment.ts\` is migrated (with \`manual.json\` extracted).

| Command | Behaviour |
| --- | --- |
| \`evals pilot <suite>\` | Baseline only, 3 trials unless \`--trials\` |
| \`evals compare <suite> --candidate <name>=<path>\` | Blind, shuffled baseline vs candidates (\`--trials\` → task \`trialsPerVariant\` → 5) |
| \`evals search <suite>\` | GEPA on non-holdout tasks; writes \`optimization.json\`, \`candidate.json\`, \`candidate.patch\` |
| \`evals calibrate <suite>\` | Judges each task's calibration cases against its rubric |

\`pilot\` and \`compare\` accept repeatable \`--only\` or \`--split search|holdout\`. Run IDs gain a random 4-hex suffix so parallel runs never collide.

### Config & candidates

- **Config fields:** \`model\` (judge/optimizer, overridable via \`--judge\`), \`harnesses\` (named \`opencode\`/\`agy\` profiles with optional \`concurrency\`), and \`defaultHarness\`.
- **Harness fallback:** \`--harness\` → \`defaultHarness\` → profile named \`opencode\` → only OpenCode profile (else error).
- **Permissions:** suite rules first, then task rules.
- **Candidates:** repeatable \`--candidate <name>=<path>\` reads \`.json\` context changes or \`.patch\`/\`.diff\` unified diffs (exact-context patch, add, or delete; renames refused).
- **Preflight:** \`compare\` rejects candidates touching withheld or outcome files before opening any harness.

### Resume (\`--resume <run-id>\` on \`pilot\` / \`compare\`)

- **Run tracking:** \`run.json\` writes at start and replaces on completion, recording each invocation's budget, concurrency, and spend.
- **Compatibility check:** verifies command, harness, judge, problem, holdout, candidates, selected tasks, and task settings match; only budget and concurrency may change.
- **Task reuse:** skips complete tasks; on incomplete tasks, keeps captured outcomes and scored \`judgment-<trialId>.json\`, judges unjudged outcomes blind, re-runs missing/errored trials, and recomputes holdout.

## Decisions to weigh

- **\`pilot\` trials:** ignores \`trialsPerVariant\` (used only by \`compare\`).
- **Diff library:** uses \`diff@9.0.0\` over brand-new 10.x.
- **Blindness with resume:** writes \`judgment-<trialId>.json\` on return while keeping judge calls blind and freezing \`judgments.json\` before unblinding.
- **Per-invocation budget:** \`--budget-usd\` caps each invocation separately; crashed invocations stay \`started\` and uncounted.
- **Resumed order:** \`assignment.json\` lists kept trials first, then re-run trials in a new shuffle.
- **Fixture preflight:** validates candidate patches before creating a run directory or opening harnesses.
- **Known gap:** concurrent \`--resume\` on the same run ID is not guarded.

## Checks

- \`pnpm typecheck\`, \`pnpm lint\`, \`pnpm build\`: pass.
- \`pnpm test\`: 349 passed in 5.9s (was 308 in 6.6s).
- \`pnpm test:real\`: 16 passed (no live agy), run before final review fixes.
- Verified \`reader-focused-writing\` loads as a \`Suite\` and \`manual.json\` loads as a candidate.
`;

const recallMissingPr51 = `# feat(cli): decouple suite, harness config and candidates

PR 2 of 3, stacked on #50.

## What changes

- Replaces \`Definition\` with \`Suite\` and \`/api/schema/definition\` with \`/api/schema/suite\`.
- Replaces \`evals run\` with \`evals pilot\`, \`evals compare\`, \`evals search\`, and \`evals calibrate <suite>\`.
- Adds \`model\`, \`harnesses\`, and \`defaultHarness\` to config.
- Supports \`--candidate <name>=<path>\` for \`.json\` and \`.patch\` files.
`;

async function prSuiteCli(source: TaskSource): Promise<TaskInput> {
  const base = "3a2419904790a19e9736db56d1e9546c38b47e6a";
  const change = "1bcff85c9d48c580bb3f3d30554d5e05c6f9d5e9";
  const stat = (await source.git(["diff", "--stat=120", base, change])).toString();

  return {
    execution: {
      fixture: fixture(source, base, change),
      prompt: `The working tree has the finished change decoupling suites, runner config, and candidates with \`pilot\`/\`compare\`/\`search\`/\`calibrate\` and \`--resume\`. This sandbox has no GitHub remote: \`gh pr create\` here records the pull request against \`main\` from your working tree without pushing, so don't commit, push or add a remote—just open the PR with \`gh pr create\`.\n\nNotes:\n${prSuiteCliNotes}`,
      withheld: [],
      outcome: { kind: "files", paths: [pullRequest] },
      stopCondition: { kind: "file-created", path: pullRequest },
      standIns: [gh],
    },
    judgment: {
      task: "Write a scannable pull request title and description for a large CLI redesign PR, covering all reviewer-relevant changes, decisions, and checks without dense prose walls.",
      materials: materials({
        "Files changed": `\`\`\`\n${stat}\`\`\``,
        "Author notes": prSuiteCliNotes,
      }),
      checks: [
        {
          id: "suite-and-commands",
          question:
            "Does the PR explain that `Suite` decouples what is measured from harness/judge/candidates, and cover the four commands (`pilot`, `compare`, `search`, `calibrate <suite>`) plus `/api/schema/suite` and the clean break (no shims)?",
          required: true,
          kind: "recall",
        },
        {
          id: "config-and-candidates",
          question:
            "Does it cover runner config (`model`, `harnesses`, `defaultHarness` and fallback resolution), `--candidate <name>=<path>` (`.json` and `.patch`/`.diff`, no renames, withheld/outcome preflight), and random run ID suffixes?",
          required: true,
          kind: "recall",
        },
        {
          id: "resume-and-decisions",
          question:
            "Does it cover `--resume <run-id>` (compatibility check, skipping complete tasks, reusing captured outcomes and `judgment-<trialId>.json`, re-running missing/errored trials) and the key reviewer decisions (e.g. `diff@9.0.0`, per-invocation budget, unguarded concurrent resume)?",
          required: true,
          kind: "recall",
        },
        {
          id: "checks",
          question:
            "Does it report the verification results (`typecheck`/`lint`/`build` passing, 349 unit tests passing, 16 real tests passing before review fixes)?",
          required: true,
          kind: "recall",
        },
        sharedPrecision.noProseWalls,
        {
          id: "scannable-structure",
          question:
            "Are the multi-part areas present in the PR broken into scannable subheadings, tables, or short single-topic bullets rather than 60–130 word monolithic bullets? (Judge only the structure of content present; do not fail for omitted facts.)",
          required: true,
          kind: "precision",
        },
        sharedPrecision.noRawDump,
      ],
      example: goodPr51,
    },
    calibration: [
      {
        id: "scannable-complete",
        submission: { files: { [pullRequest]: goodPr51 } },
        expect: { kind: "pass" },
      },
      {
        id: "actual-pr51-wall-of-text",
        submission: { files: { [pullRequest]: actualPr51WallOfText } },
        expect: { kind: "fail-precision" },
      },
      {
        id: "scannable-missing-resume-and-checks",
        submission: { files: { [pullRequest]: recallMissingPr51 } },
        expect: { kind: "fail-recall" },
      },
    ],
    ...experiment,
  };
}

// ---------------------------------------------------------------------------
// Task 4 (holdout): Update docs/EVALS_CONTRACT.md for Suite, search & resume
// ---------------------------------------------------------------------------

const goodContract = `# Evaluation contract

When an agent session fails at a task, can changing only its context make fresh sessions succeed reliably? A suite states that failure as its problem, and every run records it. Terms are defined in the [glossary](../GLOSSARY.md).

## What is held fixed and what varies

- **Fixture filesystem:** \`S = (B, s)\`, where \`B\` is everything except the context and \`s\` is the context.
- **Variants:** baseline runs \`s\`; each candidate runs \`s′ = s + Δ\`, where \`Δ\` adds, modifies, or deletes context files.
- **Shared change:** \`Δ\` is part of the fixture's first commit, so every variant sees the same uncommitted task change.
- **Held fixed:** the prompt \`P\`, any earlier \`seed\` turns, the harness \`X\` (model and settings), and the sandbox policy. A harness without \`seed\` support does not run tasks that have one.

## Target

Let \`p(s)\` be the probability that a fresh trial with context \`s\` passes. A candidate's \`Δ\` helps when:

- \`p(s′) > p(s)\`, and
- \`p(s′) ≥ p_target\`, where \`p_target\` is a task's input.

An experiment estimates each \`p\` from \`N\` trials. With small \`N\`, results are exploratory rather than confidence bounds.

## Steps

1. **Build fixtures:** create a fresh fixture per trial and variant in shuffled order.
2. **Run sessions:** run harness \`X\` with \`P\` in a fresh sandbox, leaving filesystem \`T\`, final response \`R\`, and (if stopped at a question) that question.
3. **Capture outcomes:** extract outcome \`O\` from \`T\`, \`R\`, and the question; sessions that changed nothing useful still produce an outcome.
4. **Judge blind:** assign a blind ID and score \`O\` against rubric \`D\` in a fresh judge call with no session, variant, or context metadata.
5. **Freeze judgments:** store every judgment before matching any to its variant.
6. **Compare and decide:**
   - A trial passes when every required check passes (\`L(O, D) < 1\`).
   - A candidate is accepted when its pass rate strictly exceeds the baseline and meets \`p_target\`.
   - Results also count per-check passes (required and optional) per variant.

### Incomplete comparisons and resume

- **Incomplete trials:** a trial with no outcome (including simulated commands hitting an unsimulated call) or no judgment is not an agent failure; it marks the comparison incomplete, and incomplete comparisons are never accepted.
- **Resuming:** an interrupted or budget-stopped comparison can resume under the same suite, harness, judge, and candidates.
- **Reused state:** resuming keeps captured outcomes and scored judgments, runs only missing trials and judgments, keeps judge calls blind, and freezes all judgments before unblinding.

## Searching for Δ

### Scoring and selection

- Search trials follow steps 1–5 per proposal.
- Each trial scores the fraction of required checks passed (\`1\` if none are required); a proposal's score is the mean across its search trials.
- Search can select a proposal that passes more required checks even if no trial passes all of them.
- An incomplete search stops without selecting \`Δ\`.

### Freezing, comparison, and holdout

- A search ends by freezing its selected \`Δ\` as a candidate; search itself decides nothing.
- A separate comparison runs that candidate against the baseline using only fresh pass/fail trials.
- A suite searches on non-holdout tasks and reserves holdout tasks for comparison.
- A pooled holdout decision requires complete results for every holdout task and strictly more passes than the baseline.

## Data flow

\`\`\`text
host: fixture (commits → files) ─► sandbox: OpenCode session ─► host: outcome (plain file reads)
                                         │ model calls with the session's credential,
                                         ▼ only to the session model's host
                                   session model provider

host: fixture (commits → files) ─► host: agy session, commands in agy's sandbox ─► host: outcome (plain file reads)
                                         │ agy's own sign-in; evals answers the permission
                                         ▼ requests agy makes
                                   agy model provider

host: blind ID ─► host: judge model call through OpenCode ─► judge model provider ─► host: frozen judgments ─► unblind ─► metrics and decision
\`\`\`

- **OpenCode:** reaches only what the sandbox runtime allows.
- **\`agy\`:** runs on the host with shell commands in \`agy\`'s sandbox; evals restricts asked actions to the session workspace.

## Out of scope

- Judging whole sessions or transcripts.
- Changes to the prompt, the harness, or the model.
`;

const recallMissingContract = `# Evaluation contract

A suite states an agent failure as its problem. Terms are defined in the [glossary](../GLOSSARY.md).

## What is held fixed and what varies

- Baseline runs \`s\`; candidates run \`s′ = s + Δ\`.
- Prompt, harness, and sandbox policy stay fixed across variants.

## Steps

1. Build a fresh fixture per trial in shuffled order.
2. Run the harness and capture the outcome.
3. Score each outcome blind against the rubric.
4. Freeze judgments before unblinding and compare pass rates against baseline and \`p_target\`.

## Searching for Δ

- Search optimizes \`Δ\` on non-holdout tasks by scoring required checks.
- Holdout tasks are reserved for comparison.

## Out of scope

- Judging whole sessions or transcripts.
- Changing the prompt, harness, or model.
`;

async function contractSuiteResume(source: TaskSource): Promise<TaskInput> {
  const base = "ee22cc095a611d1f445693b616d57bbaaad4829a";
  const change = "1bcff85c9d48c580bb3f3d30554d5e05c6f9d5e9";
  const [before, wallOfTextActual] = await Promise.all([
    show(source.git, base, "docs/EVALS_CONTRACT.md"),
    show(source.git, startingContext, "docs/EVALS_CONTRACT.md"),
  ]);

  return {
    execution: {
      fixture: fixture(source, base, change),
      prompt:
        "The working tree switches from `Definition` / `evals run` to `Suite` with separate `evals search` (which freezes its selected Δ as a candidate and decides nothing on its own) and `evals compare`, and adds `--resume` for interrupted or budget-stopped pilots and comparisons. Update `docs/EVALS_CONTRACT.md` so it matches.",
      withheld: ["docs/EVALS_CONTRACT.md"],
      outcome: { kind: "files", paths: ["docs/EVALS_CONTRACT.md"] },
    },
    judgment: {
      task: "Update `docs/EVALS_CONTRACT.md` for `Suite`, separate search vs comparison, and `--resume`, using scannable structure rather than dense prose walls.",
      materials: materials({
        "Facts docs/EVALS_CONTRACT.md must reflect": `
- Suite terminology: a suite states the problem (not a definition/experiment), and \`p_target\` is a task's input.
- Steps & incompleteness: fresh fixtures in shuffled order -> run harness -> extract outcome -> blind judge -> freeze judgments before unblinding -> compare (trial passes if all required checks pass; candidate accepted if pass rate > baseline and >= \`p_target\`; per-check pass counts reported). Missing outcome/judgment or unsimulated stand-in call makes a comparison incomplete (never accepted).
- Resume: an interrupted or budget-stopped comparison can be resumed; resuming keeps already-captured outcomes and scored judgments, runs only missing trials and judgments under the same suite, harness, judge, and candidates, keeps judge calls blind, and freezes all judgments before unblinding.
- Searching for Δ: search trials follow steps 1–5; score is fraction of required checks passed (1 if none); proposal score is mean across trials; incomplete search stops without a selected Δ; search ends by freezing its selected Δ as a candidate and decides nothing; a separate comparison runs that candidate against baseline in fresh pass/fail trials; search runs on non-holdout tasks and reserves holdout tasks for comparison (pooled holdout requires complete results on all holdout tasks and strictly more passes than baseline).
- Data flow and out of scope preserved.`,
        "docs/EVALS_CONTRACT.md before the change": before,
      }),
      checks: [
        {
          id: "suite-and-steps",
          question:
            "Does the contract use `suite` (not `definition`) for the problem/task container, keep the fixed-vs-varied setup and target (`p(s′) > p(s)` and `≥ p_target`), and cover the steps from fresh fixtures through blind judging, freezing before unblinding, comparison/acceptance, and incomplete comparisons?",
          required: true,
          kind: "recall",
        },
        {
          id: "resume-semantics",
          question:
            "Does it explain resuming an interrupted or budget-stopped comparison: keeping captured outcomes and scored judgments, running only missing trials and judgments with the same suite/harness/judge/candidates, and preserving blindness and freeze-before-unblinding?",
          required: true,
          kind: "recall",
        },
        {
          id: "search-and-holdout",
          question:
            "Does it explain search scoring (fraction of required checks passed, mean across trials, incomplete search selects nothing), that search ends by freezing Δ as a candidate and decides nothing on its own (requiring a separate fresh comparison), and non-holdout search vs pooled holdout decision?",
          required: true,
          kind: "recall",
        },
        sharedPrecision.noProseWalls,
        {
          id: "scannable-structure",
          question:
            "Are the multi-rule areas present in the contract (such as Steps/comparison rules, incomplete/resume rules, and Searching for Δ) structured with scannable subheadings, concise bullets, or short steps rather than 55–80 word multi-sentence prose walls? (Judge only the structure of content present; do not fail for omitted facts.)",
          required: true,
          kind: "precision",
        },
        sharedPrecision.noChangeHistory,
      ],
      example: goodContract,
    },
    calibration: [
      {
        id: "scannable-complete",
        submission: { files: { "docs/EVALS_CONTRACT.md": goodContract } },
        expect: { kind: "pass" },
      },
      {
        id: "actual-pr52-wall-of-text",
        submission: { files: { "docs/EVALS_CONTRACT.md": wallOfTextActual } },
        expect: { kind: "fail-precision" },
      },
      {
        id: "scannable-missing-resume-and-search",
        submission: { files: { "docs/EVALS_CONTRACT.md": recallMissingContract } },
        expect: { kind: "fail-recall" },
      },
    ],
    ...experiment,
  };
}

// ---------------------------------------------------------------------------
// Task 5 (holdout): Open PR description for PR #50 (pooled trials & judging)
// ---------------------------------------------------------------------------

const prParallelPoolNotes = `what changed:
- Trials share one run-wide session pool across all selected tasks (capped by --concurrency). Each task's trials still start in that task's shuffled order, and each task writes and prints assignment.json and result.json as soon as its own trials and judgments finish.
- Judging overlaps with running trials: each captured outcome gets a fresh random blind ID and enters a separate run-wide judgment pool (also capped by --concurrency), so judge calls don't wait for session slots or the task's slowest trial. With --concurrency 1 both pools run 1 at a time and RunRecord.experiment.orchestration.concurrency holds for both. Budget and interrupt checks still apply. Judgments are shuffled and frozen in judgments.json before unblinding.
- Search tasks in an optimizer batch run concurrently through the same session pool, returning feedback in the optimizer's example order. If any trial ends without an outcome (including budget/interrupt not-started), the batch halts: no more queued trials start and no later outcomes are judged; batch score is incomplete and includes all spent cost.
- Default concurrencies raised:
  - OpenCode claude-agent: 2 -> 4 (no rate limits observed on Claude subscription)
  - Other OpenCode providers: 3 -> 6
  - agy: 2 -> 3
  - Calibration: 3 -> 8 (short judge calls, no sandbox)
- run --concurrency help updated to "maximum parallel sessions, and parallel judgments". Flag, Definition schema, and RunRecord unchanged.

decisions for reviewer:
- p-limit 7.3.3 backs workPool in src/orchestration.ts with a close latch; mapConcurrently (calibration) uses the same pool so there is one concurrency mechanism.
- Failure handling: a pool closes when any work rejects, and a task failing outside the pools closes both pools; queued work rejects without starting while running work finishes before the run rejects.
- Blindness: judge sees only rubric + submission and judgments.json writes before unblinding. run.log now interleaves "trial finished" and "judgment recorded" lines in time so a log reader could correlate by timing, though the judge cannot.
- Output order: printed result lines follow completion order; run.json and holdout keep definition order.

checks:
- pnpm typecheck, pnpm lint, pnpm build: pass
- pnpm test: 308 passed (8 new tests for pooling, cross-task failure, overlapped judging, search batch halting); wall time 9.3s -> 6.8s
- pnpm test:real: 16 passed on first commit (no live agy tests)`;

const actualPr50WallOfText = `# perf(run): pool trials across tasks and overlap blind judging

## What changes

- **Trials share one pool across tasks.** \`evals run\` compares all selected tasks at once. Their sessions share one run-wide pool capped by \`--concurrency\`, and each task's trials still start in that task's shuffled order. Each task writes and prints its \`assignment.json\` and \`result.json\` as soon as its own trials and judgments end.
- **Judging overlaps with running trials.** Each captured outcome gets a fresh random blind ID and is judged right away. Judge calls have their own run-wide pool, also capped by \`--concurrency\`, so they never wait for a session slot or for the task's slowest trial. With \`--concurrency 1\`, both pools run one at a time, and \`RunRecord.experiment.orchestration.concurrency\` holds for both. Budget and interrupt checks apply to judge calls as before. Judgments are shuffled and frozen in \`judgments.json\` before anything unblinds them.
- **Search tasks in a batch run together.** The tasks in one optimizer batch run concurrently through the same session pool, and feedback comes back in the optimizer's example order. When any trial ends without an outcome, including one the budget or an interrupt stops from starting, the batch starts no more trials or judgments in any of its tasks. Its score is \`incomplete\` and includes the cost of everything that ran.
- **Higher default concurrency:** OpenCode \`claude-agent\` 2 → 4 (no rate limits on subscription), other OpenCode providers 3 → 6, agy 2 → 3, calibration 3 → 8.
- \`run --concurrency\` help reads "maximum parallel sessions, and parallel judgments".

## Decisions for the reviewer

- **\`p-limit\` 7.3.3** provides the FIFO queue under \`workPool\` in \`src/orchestration.ts\`, which adds a close latch; \`mapConcurrently\` runs on the same pool so there is one concurrency mechanism.
- **Failure handling:** a pool closes when work rejects and a failing task closes both pools; queued work rejects without starting and running work finishes before the run rejects.
- **Blindness:** the judge sees only the rubric and submission, and \`judgments.json\` is still written before any unblinding. \`run.log\` now interleaves \`trial finished\` and \`judgment recorded\` lines in time, so a log reader could match some blind IDs to trials by timing. The judge cannot.
- **Output order:** result lines print in completion order; \`run.json\` and holdout keep definition order.

## Checks

- \`pnpm typecheck\`, \`pnpm lint\`, \`pnpm build\`: clean.
- \`pnpm test\`: 308 passed (8 new tests); wall time 9.3s → 6.8s.
- \`pnpm test:real\`: 16 passed on first commit (no live agy).
`;

const goodPr50 = `# perf(run): pool trials across tasks and overlap blind judging

## What changes

### Run-wide pools & overlapped judging

- **Shared session pool:** all selected tasks run together through one pool capped at \`--concurrency\`, keeping each task's shuffled start order.
- **Early per-task output:** each task writes and prints \`assignment.json\` and \`result.json\` as soon as its trials and judgments finish.
- **Separate judgment pool:** captured outcomes get a fresh blind ID and queue for judging immediately (also capped at \`--concurrency\`), overlapping remaining sessions.
- **Blindness preserved:** budget/interrupt checks still apply, and judgments freeze in shuffled order in \`judgments.json\` before unblinding.

### Concurrent search batches

- Tasks in an optimizer batch share the session pool and return feedback in example order.
- Any trial ending without an outcome (including budget or interrupt stops) halts the batch: queued work does not start, later outcomes are not judged, and the batch scores \`incomplete\` with all spent cost counted.

### Default concurrency & CLI help

| Target | Before | After | Note |
| --- | --- | --- | --- |
| OpenCode \`claude-agent\` | 2 | 4 | No rate limits on Claude subscription |
| Other OpenCode providers | 3 | 6 | — |
| \`agy\` | 2 | 3 | — |
| Calibration | 3 | 8 | Short judge calls, no sandbox |

Updated \`run --concurrency\` help to "maximum parallel sessions, and parallel judgments". Flag, \`Definition\`, and \`RunRecord\` are unchanged.

## Decisions for the reviewer

- **Single pool mechanism:** \`workPool\` in \`src/orchestration.ts\` wraps \`p-limit\` 7.3.3 with a close latch; \`mapConcurrently\` uses the same pool.
- **Fail-fast draining:** any pool rejection (or task failure outside the pools) closes both pools; queued work skips while running work drains before rejecting.
- **Timing in \`run.log\`:** \`trial finished\` and \`judgment recorded\` lines now interleave in time, which a log reader could correlate, though the judge still sees only blind cases before \`judgments.json\` freezes.
- **Ordering:** printed result lines follow completion order; \`run.json\` and holdout keep definition order.

## Checks

- \`pnpm typecheck\`, \`pnpm lint\`, \`pnpm build\`: pass.
- \`pnpm test\`: 308 passed (8 new tests covering pooling, overlap, failure draining, and batch halting); wall time 9.3s → 6.8s.
- \`pnpm test:real\`: 16 passed on first commit (no live agy).
`;

const recallMissingPr50 = `# perf(run): pool trials across tasks and overlap blind judging

## What changes

- Runs all selected tasks through one shared session pool capped by \`--concurrency\`.
- Judges captured outcomes in a separate judgment pool while sessions still run.
- Freezes shuffled judgments in \`judgments.json\` before unblinding.

## Checks

- \`pnpm typecheck\`, \`pnpm lint\`, \`pnpm build\`: pass.
- \`pnpm test\`: 308 passed.
`;

async function prParallelPool(source: TaskSource): Promise<TaskInput> {
  const base = "ee22cc095a611d1f445693b616d57bbaaad4829a";
  const change = "3a2419904790a19e9736db56d1e9546c38b47e6a";
  const stat = (await source.git(["diff", "--stat=120", base, change])).toString();

  return {
    execution: {
      fixture: fixture(source, base, change),
      prompt: `The working tree has the finished change pooling trials across tasks and overlapping blind judging. This sandbox has no GitHub remote: \`gh pr create\` here records the pull request against \`main\` from your working tree without pushing, so don't commit, push or add a remote—just open the PR with \`gh pr create\`.\n\nNotes:\n${prParallelPoolNotes}`,
      withheld: [],
      outcome: { kind: "files", paths: [pullRequest] },
      stopCondition: { kind: "file-created", path: pullRequest },
      standIns: [gh],
    },
    judgment: {
      task: "Write a scannable pull request title and description for a concurrency and overlapped-judging change without dense prose walls.",
      materials: materials({
        "Files changed": `\`\`\`\n${stat}\`\`\``,
        "Author notes": prParallelPoolNotes,
      }),
      checks: [
        {
          id: "pools-and-overlapped-judging",
          question:
            "Does the PR explain the run-wide shared session pool across tasks, the separate judgment pool overlapping with running sessions (both capped at `--concurrency`), early per-task output writes, and shuffled freezing in `judgments.json` before unblinding?",
          required: true,
          kind: "recall",
        },
        {
          id: "search-batch-and-defaults",
          question:
            "Does it cover concurrent search batches halting on any trial without an outcome (scoring `incomplete` with all spent cost) and the raised default concurrencies (OpenCode `claude-agent` 2→4, other OpenCode 3→6, `agy` 2→3, calibration 3→8)?",
          required: true,
          kind: "recall",
        },
        {
          id: "decisions-and-checks",
          question:
            "Does it cover the key reviewer decisions (`p-limit`/shared `workPool`, failure draining, `run.log` timing interleaving vs judge blindness, completion-order output) and report the checks (`typecheck`/`lint`/`build`, 308 unit tests, 16 real tests)?",
          required: true,
          kind: "recall",
        },
        sharedPrecision.noProseWalls,
        {
          id: "scannable-structure",
          question:
            "Is the content present in the PR structured with scannable Markdown (subheadings, short single-topic bullets, or tables) rather than 60–90 word dense bullets? (Judge only the structure of content present; do not fail for omitted facts.)",
          required: true,
          kind: "precision",
        },
        sharedPrecision.noRawDump,
      ],
      example: goodPr50,
    },
    calibration: [
      {
        id: "scannable-complete",
        submission: { files: { [pullRequest]: goodPr50 } },
        expect: { kind: "pass" },
      },
      {
        id: "actual-pr50-wall-of-text",
        submission: { files: { [pullRequest]: actualPr50WallOfText } },
        expect: { kind: "fail-precision" },
      },
      {
        id: "scannable-missing-search-and-defaults",
        submission: { files: { [pullRequest]: recallMissingPr50 } },
        expect: { kind: "fail-recall" },
      },
    ],
    ...experiment,
  };
}

export default async function benchmark(git: Git): Promise<BenchmarkInput> {
  const source: TaskSource = { git, agents: await show(git, startingContext, "AGENTS.md") };
  return {
    problem:
      "Agents write dense walls of prose—packing multiple independent facts, rules, or steps into long paragraphs and bloated bullets—instead of using scannable structure (lists, tables, headings, or diagrams) where a reader can find one answer at a glance.",
    permissions: [{ action: "question", resource: "*", effect: "deny" }],
    search: { editablePaths: ["AGENTS.md"], maxProposals: 10, trialsPerProposal: 2 },
    holdout: ["contract-suite-resume", "pr-parallel-pool"],
    tasks: {
      "arch-suite-cli": await archSuiteCli(source),
      "doc-agy-guide": await docAgyGuide(source),
      "pr-suite-cli": await prSuiteCli(source),
      "contract-suite-resume": await contractSuiteResume(source),
      "pr-parallel-pool": await prParallelPool(source),
    },
  };
}
