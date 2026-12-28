# Architecture

How the commands that call a judge model share one judging path. The data models are in [`src/models.ts`](../src/models.ts).

## Case: what a judge scores

A case is a rubric and a submission. Every judge call scores one case and returns one `Judgment`. Each command builds its cases from its own input:

```
 POST /api/judge             evals run                        evals calibrate
 ───────────────             ─────────                        ───────────────
 JudgeBody                   Trial ──▶ Outcome (captured)     calibration.json
 { model, case, ... }        + the task's rubric              CalibrationSuite
                             caseOf(rubric, spec, outcome)    ──▶ CalibrationCase { taskId, id, case, expect }
        │                            │                                │
        │ case                       │                                │ case
        └────────────────────────────┼────────────────────────────────┘
                                     ▼
                        Case { rubric, submission }
                                     │
                                     ▼
                     judgeCase(judge, blindId, case) ──▶ Judgment
```

| Command | Builds a case from | Does with the judgment |
| --- | --- | --- |
| `POST /api/judge` | The request body's `case` | Returns it |
| `evals run` | Each captured outcome and its task's rubric | Freezes all of a task's judgments, then matches them to variants and counts passes |
| `evals calibrate` | Each calibration entry and its task's rubric | Compares it with the entry's expected verdict |

## Blindness

A submission holds only what the judge scores: the captured files, the final response when the task's outcome is the response, and the question the session stopped at. It has no trial ID, variant, context or session metadata, and its schema rejects any other field, so a judge cannot tell which variant produced it. A judgment is keyed by a random blind ID; only `evals run` maps blind IDs back to trials, after it has stored every judgment.

## Budget and concurrency

`evals run` and `evals calibrate` schedule paid work the same way:

- A budget stops admitting new work once the recorded cost passes `--budget-usd` or the user interrupts the command. Work already running finishes and its cost is recorded, so the total can pass the budget.
- Work the budget did not admit gets an `error` result that cost nothing: an `error` outcome for a trial, an `error` judgment for a case.
- At most `--concurrency` sessions or judgments run at once.

Costs are what OpenCode reports for each call.
