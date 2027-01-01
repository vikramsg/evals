---
name: agent-eval
description: >-
  Use only when the user explicitly asks for an agent eval. Discover or verify changes to agent context, such as AGENTS.md, a skill or REVIEW.md, by comparing hand-written or searched candidates in blind-judged sandboxed sessions.
---

# Evaluate agent context

Use `evals --help` for commands and flags, and `evals api get /api/doc` for all API routes and schemas.

## Budget

- Once the user asks for an eval and agrees on the problem statement, run pilots and calibration directly with a small budget (about $1–2).
- Before `search` or a full multi-task `compare`, ask for a budget and go-ahead, unless the user already set one or asked you to run end to end.

## Workflow

### 1. Find a real failure and state the problem

- Start from git history, PR reviews, notes or a past session (`opencode session export <id> --sanitize`).
- Write 1–2 plain sentences on what agents do wrong in general, not the incident's mechanics or workaround, e.g. "Agents write implementation details into user-facing READMEs instead of how to use the tool."

### 2. Reproduce on one task first

- Write a benchmark module whose default export takes `git` and returns a `Benchmark` with one minimal task:
  - The prompt, with earlier turns as a `seed`.
  - The starting change and withheld target files.
  - The outcome to capture.
  - A rubric with required `precision` and `recall` checks.
  - A target.
- Exclude anything that gives away the answer.
- Use a `stopCondition` when the evidence appears before the session ends.
- The judge runs blind with no tools, so put all the evidence it needs in the outcome and `materials`.
- Pilot that task alone and inspect its raw outcomes and judge reasons through the API, not only the verdicts.
- Build the rest only once the baseline fails the problem checks and passes the guardrails.

### 3. Expand the benchmark

- Add the remaining tasks.
- Reserve tasks with distinct triggers for `holdout`.
- Set `search` with the context files whose rules conflict in `editablePaths`.
- Attach `calibration` cases to each task: a `pass`, plus `fail-precision` and `fail-recall` for required checks of those kinds.

### 4. Calibrate and pilot in parallel

- Start `calibrate` and `pilot` together.
- Run each harness of a multi-harness experiment in parallel.
- Fix the rubric or `materials` until every calibration verdict matches.
- Before searching, fix or replace any task whose guardrail fails repeatedly (e.g. >1 of 3 trials); otherwise search spends its edits on the guardrail.

### 5. Search or draft Δ

- Run `search` and read its candidate diff through the API before comparing.
- Or write a `.patch` or `.json` candidate by hand.

### 6. Compare

- Compare every candidate against one shared baseline in a single `compare` run.
- Resume an interrupted or budget-stopped pilot or comparison instead of starting over.
- Report search and holdout pass rates separately.
- An incomplete run establishes nothing.

### 7. Record the decision run

- Commit one concise summary for the run behind the adopt or reject decision.
- Skip pilots and aborted runs; their artifacts stay in the runs directory.
- The summary holds:
  - The problem.
  - The run ID, benchmark commit and `@vikramsg/evals` version.
  - The harness and judge.
  - Search and holdout results.
  - Cost.
  - The unified diff of GEPA's best proposal (if a search ran) and of the adopted candidate (if different).

Keep credentials, local paths and raw session IDs out of committed files and messages.
