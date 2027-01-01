# Reader-focused writing

Agents dump implementation details and build notes into docs and PR descriptions instead of writing only what the intended reader needs. Benchmark: [experiment.ts](experiment.ts); hand-written candidate: [manual.json](manual.json).

## Runs

| Run | Kind | Result |
| --- | --- | --- |
| [2026-12-28T160330Z](runs/2026-12-28T160330Z/REPORT.md) | Baseline pilot | PR task results do not measure writing: no session opened a pull request. `readme-api-and-skill` passes 3/3, leaving no room to improve. |
| [2026-12-28T161547Z](runs/2026-12-28T161547Z/REPORT.md) | Baseline pilot | Every PR description fails precision checks; `readme-opencode-auth` fails `no-internals` 3/3. `readme-api-and-skill` passes 3/3 again, leaving no room to improve. |
| [2026-12-28T164610Z](runs/2026-12-28T164610Z/REPORT.md) | Baseline pilot | `readme-concise-overhaul` fails both precision checks 3/3 and becomes the second holdout task. |
| [2026-12-28T171658Z](runs/2026-12-28T171658Z/REPORT.md) | GEPA comparison | Not accepted: baseline and GEPA `p1` both pass 0/10 on the holdout. `p1` clears some narration and raw dumps but not diff walks or README internals. |
| [2026-12-28T185322Z](runs/2026-12-28T185322Z/REPORT.md) | Baseline pilot | With the narrowed `cost` check, `readme-opencode-auth` passes `cost` 3/3 and fails `no-internals` 3/3. |
| [2026-12-28T185500Z](runs/2026-12-28T185500Z/REPORT.md) | Baseline pilot | `readme-calibrate` fails both precision checks 3/3 with every recall check passing, and takes the comments task's place as a search task. |
| [2026-12-28T193149Z](runs/2026-12-28T193149Z/REPORT.md) | `manual` comparison | Not accepted: baseline and `manual` both pass 0/10 on the holdout. `manual` raises `no-internals`, `no-raw-dump` and `no-diff-walk` and loses some recall; it was adopted into `AGENTS.md`. |
