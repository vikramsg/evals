# Architecture

How the commands that call a judge model share one judging path. The data models are in [`src/models.ts`](../src/models.ts).

## Case: what a judge scores

A case is a rubric and a submission. Every judge call scores one case and returns one `Judgment`. Each command builds its cases from its own input:

```text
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
```

| Command | Builds a case from | Does with the judgment |
| --- | --- | --- |
| `POST /api/judge` | The request body's `case` | Returns it |
| `evals pilot`, `evals compare` | Each captured outcome and its task's rubric | Freezes all of a task's judgments, then matches them to variants and counts passes |
| `evals search` | Each captured outcome of a proposal's search trials and its task's rubric | Scores the proposal by the fraction of required checks its trials pass |
| `evals calibrate <suite>`, `POST /api/calibrate` | Each task's calibration case and the task's rubric | Compares it with the case's expected verdict |

## Blindness

A submission holds only what the judge scores: the captured files, the final response when the task's outcome is the response, and the question the session stopped at. It has no trial ID, variant, context or session metadata, and its schema rejects any other field, so a judge cannot tell which variant produced it. Each judge call sees only `{ rubric, submission }` under a random blind ID.

Each scored judgment is also written to the trial's `judgment-<trialId>.json` as soon as it is made, so `--resume` keeps it. A task's judgments are frozen in `judgments.json`, in shuffled order, before any is matched to its variant and scored; only then does `evals pilot` or `evals compare` map blind IDs back to trials.

## Budget and concurrency

`evals pilot`, `evals compare`, `evals search` and `evals calibrate` schedule paid work with [`src/orchestration.ts`](../src/orchestration.ts): no new work once `--budget-usd` is spent or the user interrupts.

A run's sessions and its judgments each have a pool shared by all its tasks, and each pool runs at most `--concurrency` at once, by default the harness profile's `concurrency` or the harness's own default. Each outcome is judged as soon as it is captured, while other sessions still run. Calibration runs at most `--concurrency` judgments at once, 8 by default.

When the budget is spent, running work finishes; when the user interrupts, running work is cancelled. `--resume <run-id>` continues such a pilot or comparison under a new budget: complete tasks are kept, captured outcomes and their scored judgments are reused, and only missing trials and judgments run.
