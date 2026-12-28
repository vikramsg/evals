---
name: agent-eval
description: >-
  Use only when the user explicitly asks for an agent eval. Discover or verify changes to agent context, such as AGENTS.md, a skill or REVIEW.md, by comparing hand-written or searched candidates in blind-judged sandboxed OpenCode sessions.
---

# Evaluate agent context

Flags: `evals --help`. Schemas: `evals api get /api/schema/definition` and `evals api get /api/doc`.

## 1. Find an observed failure

Check project history, reviews and notes, or `opencode session list` and `opencode session export <session-id> --sanitize`.

## 2. Frame it with the user

- **Problem statement:** 1–2 plain sentences on what agents do wrong. No file paths, optimizer names or guardrail lists; don't restate that the experiment tests updated context. Example: "Agents write implementation details into user-facing READMEs instead of sticking to how to use the tool."
- **Tasks:** Reproduce the prompt, relevant earlier turns and starting change. Withhold target files; exclude spoilers.
- **Outcome:** Capture the files, response or question that matters; use a `stopCondition` when the evidence appears before the session ends.
- **Rubric:** The judge runs blind without tools, so the outcome and `materials` hold all evidence. Require checks for the problem and regression guardrails (`kind`: `precision` / `recall`).
- **Candidates and holdout:** Include conflicting context files in `editablePaths`. If guidance should generalize, reserve distinct-trigger tasks for `holdout`.
- **Target pass rate and trials.**

## 3. Write the definition

Default-export `(git: Git) => Promise<DefinitionInput>` with `problem`. Fixture commits must exist locally or be fetchable from `origin`. Run project checks and review resolved inputs with the user. For a run that informs a decision, record the exact definition revision separately from the context changes it tests.

## 4. Get approval

The user approves the definition, models and `--budget-usd` before any paid call.

## 5. Run

1. **Calibrate:** Build the `POST /api/calibrate` `suite` with `pass`, plus `fail-precision` / `fail-recall` when the rubric has required checks of that kind. Run `evals calibrate <file> --budget-usd <budget>`. If any case mismatches or a reason doesn't match its submission, fix the rubric or `materials` first.
2. **Pilot:** `evals run <definition> --baseline-only --trials 3 --budget-usd <budget>`. Inspect raw outcomes, judgments and per-check passes (`evals api get /api/run/<id>/result`). The baseline must fail problem checks and pass guardrails. Narrow or fix a guardrail failing repeatedly (e.g. >1 of 3 trials), or replace the task, before searching, or the optimizer spends its edits there.
3. **Compare:** Run approved candidates; inspect `evals api get /api/run/<id>/result`. Report task and holdout pass rates separately, decisions, cost and what agents did differently. Incomplete runs don't establish improvement.

## 6. Record

Give each run that informs a decision, including pilots and incomplete runs, a new record; keep existing records and raw files intact. Include problem statement, run ID, exact definition and runner revisions, session and judge models, task and holdout results, unified diff of the best or selected candidate (even if rejected), cost and the decision's evidence.

## Hygiene

Never put credentials, tokens, local filesystem paths or raw session IDs in definitions, calibration JSON, run records or messages. Review before sharing.
