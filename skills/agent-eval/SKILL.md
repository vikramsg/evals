---
name: agent-eval
description: >-
  Use only when the user explicitly asks for an agent eval. Discover or verify changes to agent context, such as AGENTS.md, a skill or REVIEW.md, by comparing hand-written or searched candidates in blind-judged sandboxed sessions.
---

# Evaluate agent context

Use `evals <command> --help` for flags, `evals api get /api/schema/suite` for the suite schema, and `evals api get /api/doc` for the API. Task sessions run on the evals config's default harness, OpenCode unless the config says otherwise; pass `--harness <name>` for another profile, such as agy.

## Budget

Once the user asks for an eval and agrees on the problem statement, run pilots and calibration directly with a small `--budget-usd` (about 1–2). Before `search` or a full multi-task `compare`, ask for a budget and go-ahead, unless the user already set one or asked you to run end to end.

## Workflow

1. **Find a real failure and state the problem.** Start from git history, PR reviews, notes or a past session (`opencode session export <id> --sanitize`). Write 1–2 plain sentences on what agents do wrong in general, not the incident's mechanics or workaround, e.g. "Agents write implementation details into user-facing READMEs instead of how to use the tool."
2. **Reproduce on one task first.** Write a suite module whose default export takes `git` and returns a `Suite` with one minimal task: the prompt, earlier turns as a `seed`, the starting change, withheld target files, the outcome to capture, a blind rubric with required `precision` and `recall` checks, and a target. Run `evals pilot <suite> --only <task>`. Build the rest only once the baseline fails the problem checks and passes the guardrails.
3. **Expand, and run independent stages in parallel.** Add the remaining tasks, reserve tasks with distinct triggers for `holdout`, set `search` with the context files in `editablePaths`, and give each task `calibration` cases: a `pass`, plus `fail-precision` and `fail-recall` for required checks of those kinds. Start `evals calibrate <suite>` and `evals pilot <suite>` together rather than one after the other. Fix the rubric or `materials` until every verdict matches, and fix or replace any task whose guardrail fails repeatedly, otherwise search spends its edits on the guardrail. Run each harness of a multi-harness experiment in parallel.
4. **Search or draft Δ.** Run `evals search <suite>`, which writes `candidate.json` and `candidate.patch` in its run directory, and read the diff before comparing. Or write a `.patch` or `.json` candidate by hand.
5. **Compare.** Compare every candidate against one shared baseline in a single `evals compare <suite> --candidate <name>=<path> ...`. Continue an interrupted or budget-stopped pilot or comparison with `--resume <run-id>`. Read `evals api get /api/run/<id>/result` and report search and holdout pass rates separately; an incomplete run establishes nothing.
6. **Record the decision run.** Commit one concise summary for the run behind the adopt or reject decision, not for pilots or aborted runs, whose artifacts stay in the runs directory: the problem, run ID, suite commit, `@vikramsg/evals` version, harness and judge, search and holdout results, cost, and the unified diff of the selected or best candidate.

Keep credentials, local paths and raw session IDs out of committed files and messages.
