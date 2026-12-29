# Glossary

Terms used across `evals/`. Each names one thing; the code's data models use the same names.

| Term | Meaning |
| --- | --- |
| Problem | What agents do wrong, the failure an experiment tests context changes against. |
| Task | One prompt, context change, rubric and target in an experiment definition, keyed by its ID. Each task has its own experiment. |
| Environment | What every session and model call of a run shares: the runtime and the judge model. |
| Execution | Running one trial: building its fixture, running the session and capturing the outcome. |
| Case | What a judge scores: a rubric and a submission, the part of an outcome the judge sees. |
| Judgment | Scoring one case blind. A judgment passes when every required check passes. |
| Calibration | Judging known submissions, each with the verdict it expects, to check that a judge model and rubric decide as intended before an experiment relies on them. The judge is calibrated when every judgment matches its expected verdict. |
| Experiment | Scheduling a task's trials and judgments, comparing each candidate's pass rate with the baseline's and deciding whether each candidate is accepted. |
| Fixture | The task's starting filesystem: a repository with one commit and, when the task needs it, an uncommitted change. |
| Upstream repository | A Git repository pinned to named commits, such as the project a change updates, that task sessions can read. |
| Context | The part of the fixture an experiment changes, such as an `AGENTS.md` paragraph or a `REVIEW.md` bullet. The baseline runs the starting context; each candidate runs it with one change applied. |
| Candidate | One named context a task compares with the baseline, such as `manual` or `gepa`: a given change, a change an optimization searches for, or the change the definition's search selects. |
| Seed | Earlier conversation turns a task session continues; the prompt is the next user turn. |
| Stop condition | When a task session ends: when the agent finishes, as soon as a named fixture file exists, or at the first question the agent raises to the user. What the judge sees is the outcome the task names, with that question when there is one. |
| Stand-in | A host-provided command (`StandIn`) on a task session's `PATH`, outside the workspace and read-only to the session, that runs a Node module in place of a real CLI, such as `ghStandIn` for `gh`. |
| Harness | The agent program held fixed across variants, with the model it runs on and its permissions: an OpenCode agent on an OpenCode model, or the Antigravity CLI (agy) on an agy model. Only task sessions run one. |
| Session model | The model every task session runs on, named by the harness. |
| Sandbox environment | What exists for one session: a fresh workspace, home and state directory, and the runtime that starts its harness. |
| Sandbox policy | What a session may do: which paths it may read and write, and which hosts it may reach. OpenCode sessions get it from the sandbox runtime; agy sessions from agy's sandbox and the permission requests evals answers. |
| Judge model | The model that scores one case blind, in a fresh model call that never sees the variant. |
| Metric | A number computed from judgments, such as a variant's pass rate or a check's passes. |
| Trial | One fresh session of one variant, from fixture to outcome. |
| Optimization | A search for a context change. Fractional search scores select a proposal; a fresh experiment compares its pass rate with the baseline's. |
| Proposal | One context change an optimization generated and ran on search trials. The starting context is the reference, never a proposal. |
