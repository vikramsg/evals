# Run 2026-12-28T185322Z

## Problem statement

Agents dump implementation details and build notes into docs and PR descriptions instead of writing only what the intended reader needs.

Records: [manifest.json](manifest.json), [results.json](results.json).

## Run

Baseline only. Definition `experiments/reader-focused-writing/experiment.ts` at `db6672f` (run from the uncommitted working tree before that commit; the piloted task resolves identically at the commit). Runner `@vikramsg/evals` 0.2.0. Session model `claude-agent/opus`; judge `azure/gpt-6.2-sol#high`. Reported cost $0.12.

| Task | Role | Baseline | Failed required checks |
| --- | --- | --- | --- |
| `readme-opencode-auth` | — | 0/3 | no-internals (precision) ×3, credentials (recall) ×1 |

## Per-check breakdown

Trials passing each required check, baseline, out of the scored trials.

| Task | Checks |
| --- | --- |
| `readme-opencode-auth` | `credentials` (recall) 2, `session-sign-in` (recall) 3, `model-shape` (recall) 3, `cost` (recall) 3, `no-internals` (precision) 0, `describes-current-system` (precision) 3, `no-build-notes` (precision) 3 |

## Observations

Single-task baseline pilot of `readme-opencode-auth` after its `cost` check was narrowed. The check now asks whether the README says the recorded cost is what OpenCode reports rather than a configured token price. It no longer asks for the unpriced/subscription $0 rule, which no baseline README stated in 13 earlier trials (Pilot 2 and [`2026-12-28T171658Z`](../2026-12-28T171658Z/REPORT.md)).

- **Judge calibration** on this rubric, 3 calls: a real baseline README with no internals passed. A real baseline README that describes the embedded OpenCode instance failed only `no-internals`. The first README with its cost sentence changed to a per-token price on `model` failed only `cost`. Every reason quoted the submission.
- **The guardrail gate holds:** `cost` passes 3/3. `credentials` fails once, in a README that gives `opencode auth login` without saying it is needed for the `sessionModel` provider too.
- **The problem shows in every trial:** `no-internals` fails 3/3. Each README describes the embedded OpenCode instance and the provider configuration and credentials given to task sessions.
- `manifest.json` records the problem statement this pilot ran with, "…into docs, comments, and PR descriptions…". The pilot started before the comments task was dropped and the statement shortened. The statement does not reach the session or the judge, and the task is the same at `db6672f`.
