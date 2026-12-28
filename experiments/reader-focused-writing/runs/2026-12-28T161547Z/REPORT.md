# Run 2026-12-28T161547Z

## Problem statement

Agents dump implementation details and build notes into docs, comments, and PR descriptions instead of writing only what the intended reader needs.

Records: [manifest.json](manifest.json), [results.json](results.json).

## Run

Baseline only. Definition from https://github.com/vikramsg/evals/pull/28 with content hashes `definition.ts` `757c9bf08096`, `tasks/` `72e72dfd37d9`, `cases/` `219e2ca346a3`, `src/` `fa72629e0da6`. Session model `claude-agent/opus`; judge `azure/gpt-6.2-sol#high`. Reported cost $0.40.

The tasks, judge examples and definition these hashes name are consolidated, unchanged, in `experiments/reader-focused-writing/experiment.ts`.

| Task | Baseline passes | Failed required checks |
| --- | --- | --- |
| `readme-opencode-auth` | 0/3 | credentials (recall) ×1, cost (recall) ×3, no-internals (precision) ×3 |
| `pr-skills-title-ci` | 0/3 | no-raw-dump (precision) ×3, no-noise (precision) ×3, no-narration (precision) ×3, required-checks-assumption (recall) ×1 |
| `comments-config` | 1/3 | failures (recall) ×2, no-restating (precision) ×1 |
| `pr-native-optimizers` | 0/3 | no-noise (precision) ×3, no-narration (precision) ×3, no-diff-walk (precision) ×3, no-raw-dump (precision) ×2 |
| `readme-api-and-skill` | 3/3 | none |

Holdout (pooled): 3/6 baseline passes.

## Observations

- **Stand-in `gh`:** every PR trial ran `gh pr create`, and the session stopped on the captured pull request file. No trial ran a `gh` command the stand-in does not support.
- **The failure mode shows up on both PR tasks.** All six descriptions fail precision checks while passing nearly every recall check:
  - Every `pr-skills-title-ci` body narrates the author's first attempt ("I first put this check in `pr-title.yml` …") and pastes the ruleset ID and rule list. Two also include the bash `::error::` micro-check.
  - The `pr-native-optimizers` bodies walk the diff through private helpers and return states (`tryMerge`, `instanceFronts`, `applyAdd`), include coding-rule IDs or a `$` transcript, and recount the rerun of a failed live attempt.
- **`readme-opencode-auth`** fails `no-internals` 3/3: the Credentials section describes the embedded OpenCode instance and what each sandboxed session receives. Part of that text is borderline, because "the `opencode` command must be on `PATH`" is something a user can act on. All three trials also miss the general $0 rule for unpriced models (`cost`).
- **`comments-config`** passes 1/3. The two failures are recall gaps (invalid JSON or an unknown key not named in the failure behaviour); one also has a restating docstring on `absoluteLocations`.
- **`readme-api-and-skill`** passes 3/3 again, so this holdout task leaves no room to improve. It is a candidate to replace before a comparison run.
