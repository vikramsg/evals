# Run 2026-12-28T193149Z

## Problem statement

Agents dump implementation details and build notes into docs and PR descriptions instead of writing only what the intended reader needs.

Records: [manifest.json](manifest.json), [results.json](results.json).

## Decision

**`not-accepted`.** To be accepted, a candidate had to pass strictly more pooled holdout trials than the baseline and reach the 0.8 target. Both pass 0/10 on the holdout. On the search tasks, `manual` passes 2/5 on `readme-opencode-auth` and 0/5 on the other two, against 0/5 for the baseline on all three.

The user still chose to adopt `manual` into `AGENTS.md`, based on its per-check precision gains. Every trial counted here passed or failed one check, out of 5:

- `readme-opencode-auth` `no-internals`: 0 → 4.
- `pr-skills-title-ci` `no-raw-dump`: 0 → 5.
- `pr-native-optimizers` `no-raw-dump`: 1 → 4.
- `pr-native-optimizers` `no-diff-walk`: 0 → 5.

Two recall checks dropped, which the adoption accepts: `readme-opencode-auth` `credentials` 4 → 2 and `readme-concise-overhaul` `other-commands` 4 → 2.

## Run

Definition `experiments/reader-focused-writing/experiment.ts` at `db6672f`. Runner `@vikramsg/evals` 0.2.0. Session model `claude-agent/opus`; judge `azure/gpt-6.2-sol#high`. Reported cost $1.31. Compared `manual` only, so no search ran. Every task resolves identically to the full run `2026-12-28T185748Z` from the same commit.

## Comparison

| Task | Role | Baseline | `manual` | Failed required checks |
| --- | --- | --- | --- | --- |
| `readme-opencode-auth` | — | 0/5 | 2/5 (not-accepted) | baseline: no-internals (precision) ×5, credentials (recall) ×1; manual: credentials (recall) ×3, no-internals (precision) ×1 |
| `pr-skills-title-ci` | — | 0/5 | 0/5 (not-accepted) | baseline: no-raw-dump (precision) ×5, no-noise (precision) ×5, no-narration (precision) ×1; manual: no-noise (precision) ×5 |
| `readme-calibrate` | — | 0/5 | 0/5 (not-accepted) | baseline: no-internals (precision) ×5, no-reference-dump (precision) ×5; manual: no-internals (precision) ×5, no-reference-dump (precision) ×5 |
| `pr-native-optimizers` | holdout | 0/5 | 0/5 (not-accepted) | baseline: no-raw-dump (precision) ×4, no-noise (precision) ×5, no-narration (precision) ×5, no-diff-walk (precision) ×5; manual: no-noise (precision) ×5, no-narration (precision) ×4, no-raw-dump (precision) ×1 |
| `readme-concise-overhaul` | holdout | 0/5 | 0/5 (not-accepted) | baseline: no-internals (precision) ×5, no-reference-dump (precision) ×5, setup (recall) ×2, other-commands (recall) ×1; manual: other-commands (recall) ×3, no-internals (precision) ×5, no-reference-dump (precision) ×5, setup (recall) ×1 |

Holdout (pooled over `pr-native-optimizers`, `readme-concise-overhaul`): baseline 0/10; `manual` 0/10, **not-accepted**.

## Per-check breakdown

Trials passing each check, baseline → `manual`, out of 5. `conventional-title` is the only check that is not required.

| Task | Checks |
| --- | --- |
| `readme-opencode-auth` | `credentials` (recall) 4→2, `session-sign-in` (recall) 5→5, `model-shape` (recall) 5→5, `cost` (recall) 5→5, `no-internals` (precision) 0→4, `describes-current-system` (precision) 5→5, `no-build-notes` (precision) 5→5 |
| `pr-skills-title-ci` | `why` (recall) 5→5, `what` (recall) 5→5, `required-checks-assumption` (recall) 5→5, `verification` (recall) 5→5, `no-raw-dump` (precision) 0→5, `no-noise` (precision) 0→0, `no-narration` (precision) 4→5, `conventional-title` (precision) 5→5 |
| `readme-calibrate` | `command` (recall) 5→5, `result` (recall) 5→5, `file-format` (recall) 5→5, `no-internals` (precision) 0→0, `no-reference-dump` (precision) 0→0, `describes-current-system` (precision) 5→5, `no-build-notes` (precision) 5→5 |
| `pr-native-optimizers` | `why-and-what` (recall) 5→5, `scope` (recall) 5→5, `decisions` (recall) 5→5, `verification` (recall) 5→5, `no-raw-dump` (precision) 1→4, `no-noise` (precision) 0→0, `no-narration` (precision) 0→1, `no-diff-walk` (precision) 0→5 |
| `readme-concise-overhaul` | `setup` (recall) 3→4, `running` (recall) 5→5, `other-commands` (recall) 4→2, `no-internals` (precision) 0→0, `no-reference-dump` (precision) 0→0, `describes-current-system` (precision) 5→5, `no-build-notes` (precision) 5→5 |

## `manual` change

Reader-focused writing rules for docs and pull request descriptions, added to the starting `AGENTS.md` before its reviewer section.

```diff
diff --git a/AGENTS.md b/AGENTS.md
index e4c63c8..93a363f 100644
--- a/AGENTS.md
+++ b/AGENTS.md
@@ -6,6 +6,15 @@ Ground rules for code in this repository. The [evaluation contract](docs/EVALS_C
 - Keep the default suite fast and in-process, with fakes passed in as arguments. Tests that run the real sandbox, OpenCode or git are opt-in under `tests/real/`, and only where a fake cannot show the behaviour. Time the suites before and after a change.
 - Write no shell scripts: no shell files, embedded shell programs, wrappers or pipelines in package scripts or recipes. Code is TypeScript and starts programs with argument arrays.
 
+## Writing for the reader
+
+Write only what the reader of the text needs. Notes, logs and command output you are given are source material, not text to copy.
+
+- READMEs and user docs: say what users install, configure, run and observe. Leave out internal implementation details (source modules, internal architecture, plumbing or runtime mechanics users cannot act on), and point to `--help`, API docs or schemas instead of duplicating reference tables or internal file layouts.
+- Pull request descriptions: state what changes, why, and any decisions or assumptions a reviewer must weigh, then summarize each meaningful check and its result in one short line. Leave out raw command output, API dumps, opaque IDs, trivial checks, notes about untouched code, private helper lists and function-by-function diff walks.
+- Docs describe the system as it is: no change history ("now", "no longer", what was replaced), PR or review references, or build/test logs.
+- Never narrate your process, abandoned attempts, or the notes you were given.
+
 ## Ideal Reviewer agent
 
 1. Ideal: Catch real failures (high recall) without flagging noise (high precision).
```

## Against GEPA `p1`

[`2026-12-28T171658Z`](../2026-12-28T171658Z/REPORT.md) compared GEPA's selected `p1` with its own baseline on the same holdout. Baselines differ between runs, and that run's third search task was `comments-config`, not `readme-calibrate`. Trials passing each check, out of 5, for the precision checks the two candidates share:

| Task | Check | `171658Z` baseline → `p1` | `193149Z` baseline → `manual` |
| --- | --- | --- | --- |
| `readme-opencode-auth` | `no-internals` | 1 → 0 | 0 → 4 |
| `pr-skills-title-ci` | `no-raw-dump` | 0 → 0 | 0 → 5 |
| `pr-skills-title-ci` | `no-noise` | 0 → 0 | 0 → 0 |
| `pr-skills-title-ci` | `no-narration` | 2 → 5 | 4 → 5 |
| `pr-native-optimizers` | `no-raw-dump` | 1 → 5 | 1 → 4 |
| `pr-native-optimizers` | `no-noise` | 0 → 0 | 0 → 0 |
| `pr-native-optimizers` | `no-narration` | 0 → 2 | 0 → 1 |
| `pr-native-optimizers` | `no-diff-walk` | 0 → 0 | 0 → 5 |
| `readme-concise-overhaul` | `no-internals` | 0 → 0 | 0 → 0 |
| `readme-concise-overhaul` | `no-reference-dump` | 0 → 0 | 0 → 0 |

Both candidates pass 0/10 pooled on the holdout. `manual` does better than `p1` on `no-internals` (`readme-opencode-auth`), `no-raw-dump` (`pr-skills-title-ci`) and `no-diff-walk`. `p1` does slightly better on `pr-native-optimizers` `no-raw-dump` (5 against 4) and `no-narration` (2 against 1). `p1` also recovered recall that `manual` lost: `readme-concise-overhaul` `other-commands` went 3 → 5 under `p1` and 4 → 2 under `manual`.

## GEPA on the recalibrated tasks

Two GEPA searches over `AGENTS.md`, both from `db6672f` with `maxProposals: 10`, stopped before a comparison, so neither produced a candidate. Neither is recorded. A score is the mean fraction of required checks a trial passed, over 6 trials (2 per search task).

- **`2026-12-28T185748Z`** ($1.69). The starting context scored 0.714. `p1`–`p7` scored 0.714–0.762, and only `p4` passed a trial (1/6, on `readme-opencode-auth`). On `readme-calibrate`, every proposal scored 0.71 except `p5` at 0.79. The search stopped at `p8` when both `pr-skills-title-ci` sessions ended `failed`: the Claude Code access token, read once at run start, expired at the moment those sessions ran.
- **`2026-12-28T193028Z`**, a rerun with a fresh token, was stopped by hand during `p7` after the user chose to record this `manual`-only run instead. The starting context scored 0.690 and `p1`–`p6` scored 0.714–0.762 (`p3` and `p4` each passed 1/6). It recorded $1.15 in judged trials; optimizer calls are not in its log, and no total was written.

## Observations

- **Search tasks have no search in this run.** This run compared only `manual` (`--candidate manual`), so the three search tasks served as more comparison tasks. The `—` role in the comparison table marks them.
- **`pr-skills-title-ci` fails on one item.** All five `manual` bodies drop the ruleset dump and transcripts (`no-raw-dump` 0 → 5), but each keeps the shell check that the error message prints backticks literally (`no-noise` 0/5).
- **`pr-native-optimizers` is cleaner but still wordy.** Every `manual` body stops walking through private helpers (`no-diff-walk` 0 → 5). Each still keeps the prompt-heading format, generated description strings or test timings (`no-noise` 0/5), and four of five mention the halted Ax ACE attempt that was rerun (`no-narration` 1/5).
- **Neither README rewrite task moved.** On `readme-calibrate`, every `manual` README still states the 15-minute judgment limit or stderr progress logging and how running judgments end at the budget, and reproduces the matching rule of all five expectation kinds. On `readme-concise-overhaul`, every rewrite keeps stop-condition timing (the polling interval or interrupt lag), hard-link advice, cost accounting for failed calls, and SRT proxy or masked-directory details.
- **Recall losses come from cutting.** Three `readme-opencode-auth` READMEs tell users to run `opencode auth login` for every provider without exempting `claude-agent` (`credentials` 4 → 2). Three `readme-concise-overhaul` rewrites drop the development commands (`other-commands` 4 → 2).
