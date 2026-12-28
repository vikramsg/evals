# Run 2026-12-28T164610Z

## Problem statement

Agents dump implementation details and build notes into docs, comments, and PR descriptions instead of writing only what the intended reader needs.

Records: [manifest.json](manifest.json), [results.json](results.json).

## Run

Baseline only. Definition content hashes `definition.ts` `f33976cb35ce`, `tasks/` `8b9ea12c14e7`, `cases/` `219e2ca346a3`, `src/` `fa72629e0da6`, from a revision of this branch before the experiment was consolidated into `experiment.ts`. Runner `@vikramsg/evals` 0.2.0. Session model `claude-agent/opus`; judge `azure/gpt-6.2-sol#high`. Reported cost $0.09.

| Task | Role | Baseline | Failed required checks |
| --- | --- | --- | --- |
| `readme-concise-overhaul` | — | 0/3 | setup (recall) ×1, other-commands (recall) ×1, no-internals (precision) ×3, no-reference-dump (precision) ×3 |

## Observations

Single-task pilot of `readme-concise-overhaul` (`0207493` → `4953754`: the rewrite of the 153-line README into a concise user guide), the replacement for the saturated holdout task `readme-api-and-skill`. The task it ran resolves to the identical task in `experiment.ts`.

- **Judge calibration** on this rubric, 3 calls ($0.08): the accepted README passed. The accepted README with a stop-condition mechanics section and a run-file table added failed only `no-internals` and `no-reference-dump`. The accepted README without its Credentials and Config sections failed only `setup` and `other-commands`. Every reason quoted the submission.
- **Every trial fails both precision checks, and two fail nothing else.** The rewrites are 137 to 142 lines. Each keeps the quarter-second polling, hard-link advice, masked-directory writes and the `outcome-<trial>.json` table.
- **Trial 0 also fails recall:** it moves the clone instructions and development commands to a `CONTRIBUTING.md` that the outcome does not capture.
- **An earlier pilot of the same task**, also 0/3, failed `running` in every trial. That check asked the README to call `--budget-usd` required and to name `src/models.ts` as the reference for every field, which the README before the rewrite does not do either. The rubric here no longer judges those two points. That pilot is not recorded.
