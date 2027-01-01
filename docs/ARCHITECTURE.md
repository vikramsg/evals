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

A submission holds only what the judge scores:

- The captured files.
- The final response, when the task's outcome is the response.
- The question the session stopped at.

A judge cannot tell which variant produced a submission:

- It has no trial ID, variant, context or session metadata.
- Its schema rejects any other field.
- Each judge call sees only `{ rubric, submission }`, under a random blind ID.

Judgments are stored before they are unblinded:

- Each judgment is written to the trial's `judgment-<trialId>.json` as it returns, so `--resume` can keep it.
- A task's judgments are frozen in `judgments.json`, in shuffled order, before they are matched to variants and pass rates are computed.

## Budget and concurrency

`evals pilot`, `evals compare`, `evals search` and `evals calibrate` schedule paid work with [`src/orchestration.ts`](../src/orchestration.ts).

### Stopping

| Trigger | New work | Running work |
| --- | --- | --- |
| `--budget-usd` is spent | Not started | Finishes |
| The user interrupts | Not started | Cancelled |

### Concurrency

- A run's sessions share one pool across all its tasks; its judgments share another.
- Each pool runs at most `--concurrency` at once.
- `--concurrency` defaults to the harness profile's `concurrency`, else the harness's own default.
- Each outcome is judged as soon as it is captured, while other sessions still run.
- Calibration runs at most `--concurrency` judgments at once, 8 by default.

### Resuming

`--resume <run-id>` continues a stopped pilot or comparison under a new budget. It reuses each complete task's `result.json`, each captured `outcome-<trialId>.json` and each scored `judgment-<trialId>.json`. The [evaluation contract](EVALS_CONTRACT.md#resuming-a-comparison) states what resuming guarantees.
