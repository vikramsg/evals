# Architecture

How every action goes through one API boundary, and how the actions that call a judge model share one judging path. The data models are in [`src/models.ts`](../src/models.ts).

## One boundary

Every action is a route under `/api/` in [`src/api/`](../src/api/). `evals pilot`, `compare`, `search`, `calibrate` and `skill` parse flags and send a request to the matching route; `evals api <method> <path>` sends a request directly.

`GET /api/doc` lists every route with its parameter, body and output JSON Schemas.

## Case: what a judge scores

A case is a rubric and a submission. Every judge call scores one case and returns one `Judgment`.

```text
 POST /api/judge       POST /api/runs/{pilot,compare,search}     POST /api/calibrate
                       POST /api/runs/:id/resume
 ───────────────       ─────────────────────────────────────     ───────────────────────────────────────
 JudgeBody.case        Trial ──▶ Outcome (captured)              kind: "benchmark"      kind: "inline"
                       + the task's rubric                       benchmark tasks'       CalibrateBody.suite
                                                                 calibration cases
                                                                        └── CalibrationSuite ──┘
                                                                                   │
                                                                                   ▼
                                                                            CalibrationCase
     │                            │                                                │
     └────────────────────────────┼────────────────────────────────────────────────┘
                                  ▼
                     Case { rubric, submission }
                                  │
                                  ▼
                       judgeCase ──▶ Judgment
```

| Route | CLI | Builds a case from | Does with the judgment |
| --- | --- | --- | --- |
| `POST /api/judge` | — | The request body's `case` | Returns it |
| `POST /api/runs/pilot`, `POST /api/runs/compare` | `evals pilot`, `evals compare` | Each captured outcome and its task's rubric | Freezes all of a task's judgments, then matches them to variants and counts passes |
| `POST /api/runs/:id/resume` | `--resume <run-id>` | Each captured outcome without a scored judgment | Same as the pilot or comparison it continues |
| `POST /api/runs/search` | `evals search` | Each captured outcome of a proposal's search trials and its task's rubric | Scores the proposal by the fraction of required checks its trials pass |
| `POST /api/calibrate` with `kind: "benchmark"` | `evals calibrate <benchmark>` | Each benchmark task's calibration case and the task's rubric | Compares it with the case's expected verdict |
| `POST /api/calibrate` with `kind: "inline"` | — | Each case of the `suite` in the body, with its own model | Compares it with the case's expected verdict |

## Blindness

A submission holds only what the judge scores:

- The captured files.
- The final response, when the task's outcome is the response.
- The question the session stopped at.

A judge cannot tell which variant produced a submission.

Judgments are stored before they are unblinded.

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

### Resuming

`--resume <run-id>` continues a stopped pilot or comparison under a new budget. It reuses each complete task's `result.json`, each captured `outcome-<trialId>.json` and each scored `judgment-<trialId>.json`.
