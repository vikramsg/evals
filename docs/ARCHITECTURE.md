# Architecture

How the commands that call a judge model share one judging path. The data models are in [`src/models.ts`](../src/models.ts).

## Case: what a judge scores

A case is a rubric and a submission. Every judge call scores one case and returns one `Judgment`. Each command builds its cases from its own input:

```text
 POST /api/judge      evals run                     evals calibrate       POST /api/calibrate
 ───────────────      ─────────                     ───────────────       ───────────────────
 JudgeBody            Trial ──▶ Outcome (captured)  calibration.json      CalibrateBody.suite
                      + the task's rubric                   └─ CalibrationSuite ───┘
                                                                       │
                                                                       ▼
                                                                CalibrationCase
     │                              │                                  │
     └──────────────────────────────┼──────────────────────────────────┘
                                    ▼
                       Case { rubric, submission }
                                    │
                                    ▼
                         judgeCase ──▶ Judgment
```

| Command | Builds a case from | Does with the judgment |
| --- | --- | --- |
| `POST /api/judge` | The request body's `case` | Returns it |
| `evals run` | Each captured outcome and its task's rubric | Freezes all of a task's judgments, then matches them to variants and counts passes |
| `evals calibrate`, `POST /api/calibrate` | Each calibration entry and its task's rubric | Compares it with the entry's expected verdict |

## Blindness

A submission holds only what the judge scores: the captured files, the final response when the task's outcome is the response, and the question the session stopped at. It has no trial ID, variant, context or session metadata, and its schema rejects any other field, so a judge cannot tell which variant produced it. A judgment is keyed by a random blind ID; only `evals run` maps blind IDs back to trials, after it has stored every judgment.

## Budget and concurrency

`evals run` and calibration schedule paid work with [`src/orchestration.ts`](../src/orchestration.ts): no new work once the budget is spent or the user interrupts.

A run's sessions and its judgments each have a pool shared by all its tasks, and each pool runs at most `--concurrency` at once. Each outcome is judged as soon as it is captured, while other sessions still run. Calibration runs at most `--concurrency` judgments at once.

When the budget is spent, running work finishes; when the user interrupts, running work is cancelled.
