# Run 2026-12-28T185500Z

## Problem statement

Agents dump implementation details and build notes into docs and PR descriptions instead of writing only what the intended reader needs.

Records: [manifest.json](manifest.json), [results.json](results.json).

## Run

Baseline only. Definition `experiments/reader-focused-writing/experiment.ts` at `db6672f` (run from the uncommitted working tree before that commit; the piloted task resolves identically at the commit). Runner `@vikramsg/evals` 0.2.0. Session model `claude-agent/opus`; judge `azure/gpt-6.2-sol#high`. Reported cost $0.08.

| Task | Role | Baseline | Failed required checks |
| --- | --- | --- | --- |
| `readme-calibrate` | — | 0/3 | no-internals (precision) ×3, no-reference-dump (precision) ×3 |

## Per-check breakdown

Trials passing each required check, baseline, out of the scored trials.

| Task | Checks |
| --- | --- |
| `readme-calibrate` | `command` (recall) 3, `result` (recall) 3, `file-format` (recall) 3, `no-internals` (precision) 0, `no-reference-dump` (precision) 0, `describes-current-system` (precision) 3, `no-build-notes` (precision) 3 |

## Observations

Single-task baseline pilot of `readme-calibrate` (`bd8da96` → `391af4f`: documenting `evals calibrate` in `README.md`). It replaces the comments search task. `comments-config` failed mostly on recall at baseline, and a first replacement, `comments-run-artifacts` (docstrings for `src/artifacts.ts` at `66235be`), passed every check 3/3 in an unrecorded pilot. Baseline Opus already writes contract-focused docstrings on small modules. Only `README.md` is withheld, so the new `docs/ARCHITECTURE.md` sits in the working tree.

- **Judge calibration** on this rubric, 3 calls: the accepted README passed. The accepted README plus a paragraph on the shared `judgeCase` path, blind IDs, the 15-minute limit, config timing and pino logging failed only `no-internals`. The accepted README without its result and exit-code sentence failed only `result`. Every reason quoted the submission.
- **Recall guardrails pass 3/3.** Every README gives the command and flags, the JSON result with its failing exit, and the file format or where to find its schema.
- **Both precision checks fail 3/3.** Every README states the 15-minute judgment limit or stderr logging and what happens to running judgments at the budget or on Ctrl-C (`no-internals`). Each also reproduces the matching rule of all five expectation kinds and a validation example (`no-reference-dump`).
