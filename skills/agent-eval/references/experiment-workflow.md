# Context experiment workflow

Compare a change in agent context with the starting context while keeping the task, fixture outside the context, prompt, harness and model fixed. Blind the judge to which context produced the submission. A candidate helps only if its observed pass rate exceeds the baseline's and reaches the target.

## Frame the experiment

Start from a session, review or PR where an agent did the wrong thing. Agree with the user on:

- **Problem statement:** Inspect all the context the agent used; conflicting instructions can explain a failure as well as a missing rule. Write it as described under [Problem statement](#problem-statement).
- **Tasks:** Reproduce the prompt, earlier turns if relevant, and the change the agent saw. Withhold the files the agent must produce and exclude material that gives away the answer.
- **Outcome:** Capture the files, response or question that matters. Use a stop condition when the evidence appears before the session ends.
- **Rubric:** Give a blind judge enough evidence in the outcome and judge-only materials to decide every check without tools. Require checks for both the failure in the problem statement and the regressions a candidate must not introduce; tag `kind` as `precision` or `recall` where it helps distinguish them.
- **Candidates:** Compare a proposed edit, a search, or both against the same baseline. Include context files with conflicting guidance among the editable paths. If the guidance should generalize, reserve tasks with distinct triggers for the holdout.
- **Target and trials:** Agree on the pass rate worth adopting and how many trials to run. A small run shows what happened in those trials; it does not establish a confidence bound.

### Problem statement

State what agents do wrong in one or two plain sentences. Do not list file paths, optimizer names, or every guardrail, and do not restate that the experiment tests whether updated context fixes it.

- **Bad:** "When updating documentation for a code or config change, agents leak implementation notes, internal mechanics, log traces, and over-defensive caveats into committed user-facing files (`README.md`, CLI docs, comments) instead of keeping them out of the repository. This experiment tests whether editing `docs/style.md` via GEPA stops that leak without dropping keys, commands, setup steps, or blockers."
- **Good:** "Agents write implementation details into user-facing READMEs instead of sticking to how to use the tool."

## Write the definition

Read the definition schema with `evals api get /api/schema/definition`. Export `(git: Git) => Promise<DefinitionInput>` as default, with the agreed problem statement as `problem`. Put the definition in a location chosen for the project. Fixture commits must be present locally or fetchable from `origin`. Run the project's relevant checks and review the resolved inputs with the user. For a run that informs a decision, record the exact definition revision separately from the context changes it tests.

## Run

Obtain the user's approval of the definition, models and budget before a paid call. Keep credentials out of definitions, calibration JSON, run records and messages.

- **Judge calibration:** Use `evals api get /api/doc` for the `POST /api/calibrate` `suite` schema. Build a calibration JSON with the judge model, rubric, a known-good submission (`pass`), and—when the rubric has required precision and recall checks—submissions that should fail each (`fail-precision`, `fail-recall`). Run `evals calibrate <calibration.json> --budget-usd <approved-budget>` (or `evals api post /api/calibrate --data @body.json`). Check that the judge's reasons are supported by the submissions, and fix the rubric or judge-only materials before comparing candidates if any case mismatches.
- **Baseline pilot:** Use `evals run <definition> --baseline-only --trials 3 --budget-usd <approved-budget>`. Inspect the raw outcomes and judgments in the run directory. Check that the trial saw the intended fixture, that the reasons are supported by the outcomes, and that the baseline leaves room to improve. Read each check's passes with `evals api get /api/run/<id>/result`: the baseline should fail on the checks for the problem statement and pass the regression guardrails. If a guardrail fails repeatedly at baseline (for example, in more than one of three pilot trials), narrow or fix it, or replace the task, before running a search; otherwise the optimizer spends its edits on that guardrail instead of the problem.
- **Full comparison:** Run the approved candidates with the approved budget. From the target repository, inspect the result with `evals api get /api/run/<id>/result`. Use `--out <dir>` if the run used a custom output directory or you are inspecting from another directory. Report task pass rates, decisions, cost, and what the outcomes show the agents did differently. Report the holdout separately when there is one. An incomplete comparison cannot establish an improvement.

## Record

Record the problem statement, run ID, exact definition and runner revisions, session and judge models, task and holdout results, the unified diff of the best or selected candidate (even when rejected), cost, and the evidence behind the decision. Include an incomplete run or pilot if it informed the decision. Keep raw files and existing records intact, and review any material for sensitive content before sharing it.
