# Glossary

Terms used across `evals/`. Each names one thing; the code's data models use the same names.

| Term | Meaning |
| --- | --- |
| Problem | What agents do wrong, the failure a benchmark tests context changes against. |
| Benchmark | What a context change is measured against: the problem, the tasks, and optionally a shared fixture and permissions, a holdout and a search. A benchmark module's default export builds it from `git`. The harness, the judge model and the candidates are not part of it. |
| Task | One entry of a benchmark, keyed by its ID: how its trials run, the rubric their outcomes are judged on, its calibration cases, its target pass rate and its trials per variant. Each task has its own experiment. |
| Environment | What every session and model call of a run shares: the runtime and the judge model. |
| Config | The evals settings: the fixture repository, the runs directory, the judge and optimizer model, and the harness profiles task sessions can run on, with the default one. |
| Execution | Running one trial: building its fixture, running the session and capturing the outcome. |
| Case | What a judge scores: a rubric and a submission, the part of an outcome the judge sees. |
| Judgment | Scoring one case blind. A judgment passes when every required check passes. |
| Calibration | Judging a task's known submissions, its calibration cases, each with the verdict it expects, to check that a judge model and the task's rubric decide as intended before an experiment relies on them. The judge is calibrated when every judgment matches its expected verdict. |
| Experiment | Scheduling a task's trials and judgments, comparing each candidate's pass rate with the baseline's and deciding whether each candidate is accepted. A pilot runs the baseline alone. |
| Fixture | The task's starting filesystem: a repository with one commit and, when the task needs it, an uncommitted change. |
| Upstream repository | A Git repository pinned to named commits, such as the project a change updates, that task sessions can read. |
| Context | The part of the fixture an experiment changes, such as an `AGENTS.md` paragraph or a `REVIEW.md` bullet. The baseline runs the starting context; each candidate runs it with one change applied. |
| Candidate | One named context change a comparison runs against the baseline, such as `manual` or `gepa`: a `.json`, `.patch` or `.diff` file, a change given inline in the request, or the one a finished search run selected. |
| Seed | Earlier conversation turns a task session continues; the prompt is the next user turn. |
| Stop condition | When a task session ends: when the agent finishes, as soon as a named fixture file exists, or at the first question the agent raises to the user. What the judge sees is the outcome the task names, with that question when there is one. |
| Stand-in | A host-provided command (`StandIn`) on a task session's `PATH`, outside the workspace and read-only to the session, that runs a Node module in place of a real CLI, such as `ghStandIn` for `gh`. |
| Harness | The agent program held fixed across variants, with the model it runs on: an OpenCode agent on an OpenCode model, or the Antigravity CLI (agy) on an agy model. The config names harness profiles and `--harness` picks one. Only task sessions run one. |
| Session model | The model every task session runs on, named by the harness profile. |
| Sandbox environment | What exists for one session: a fresh workspace, home and state directory, and the runtime that starts its harness. |
| Sandbox policy | What a session may do: which paths it may read and write, and which hosts it may reach. OpenCode sessions get it from the sandbox runtime; agy sessions from agy's sandbox and the permission requests evals answers. |
| Judge model | The model that scores one case blind, in a fresh model call that never sees the variant. |
| Metric | A number computed from judgments, such as a variant's pass rate or a check's passes. |
| Trial | One fresh session of one variant, from fixture to outcome. |
| Trial state | Where a recorded trial stands: `pending` (not yet captured), `errored` (ended without an outcome), `captured` (no scored judgment yet) or `scored`. |
| Optimization | A search for a context change on a benchmark's non-holdout tasks. Fractional search scores select a proposal, which the search writes out as a candidate; a separate comparison runs it in fresh trials against the baseline. |
| Proposal | One context change an optimization generated and ran on search trials. The starting context is the reference, never a proposal. |
