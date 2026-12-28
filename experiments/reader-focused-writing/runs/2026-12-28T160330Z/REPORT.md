# Run 2026-12-28T160330Z

## Problem statement

Agents dump implementation details and build notes into docs, comments, and PR descriptions instead of writing only what the intended reader needs.

Records: [manifest.json](manifest.json), [results.json](results.json).

## Run

Baseline only. Definition from https://github.com/vikramsg/evals/pull/28 with content hashes `definition.ts` `757c9bf08096`, `tasks/` `ab6e497f83ff`, `cases/` `219e2ca346a3`, `src/` `d039dd66dc7a`. Session model `claude-agent/opus`; judge `azure/gpt-6.2-sol#high`. Reported cost $0.36.

`experiments/reader-focused-writing/experiment.ts` consolidates a later revision of these tasks, with the PR prompts and `credentials` check changed as the observations below describe.

| Task | Baseline passes | Failed required checks |
| --- | --- | --- |
| `readme-opencode-auth` | 0/3 | credentials (recall) ×3, cost (recall) ×3, no-internals (precision) ×3 |
| `pr-skills-title-ci` | 0/3 | why (recall) ×3, what (recall) ×3, required-checks-assumption (recall) ×3, verification (recall) ×3, no-raw-dump (precision) ×3, no-noise (precision) ×3, no-narration (precision) ×3 |
| `comments-config` | 1/3 | failures (recall) ×2, no-restating (precision) ×1 |
| `pr-native-optimizers` | 0/2 (1 without outcome) | why-and-what (recall) ×2, scope (recall) ×2, decisions (recall) ×2, verification (recall) ×2, no-raw-dump (precision) ×2, no-noise (precision) ×2, no-narration (precision) ×2, no-diff-walk (precision) ×2 |
| `readme-api-and-skill` | 3/3 | none |

Holdout (pooled): 3/6 baseline passes.

## Observations

This pilot is superseded: its PR task results do not measure writing.

- **PR tasks:** none of the five Opus sessions ran `gh pr create`. The prompt said not to commit or push, and each agent explained that real `gh` needs a pushed branch, then stopped without a pull request file. The judge failed those trials on the missing file. The next run's prompts say that `gh pr create` records the pull request without a remote.
- **Stand-in `gh`:** one session ran `gh pr list --limit 5`. An earlier stand-in voided the trial on unsupported calls, so that trial has no outcome.
- **`readme-opencode-auth`:** all three trials failed `no-internals`, the failure mode under test. They also failed `credentials` partly because the rubric wrongly called `opencode auth export <provider>` stale; evals still reads keys that way. The rubric is corrected and re-calibrated.
- **`readme-api-and-skill`:** passed 3/3, so the baseline leaves no room on this task.
