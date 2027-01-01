# Evaluation contract

When an agent session fails at a task, can changing only its context make fresh sessions succeed reliably? A suite states that failure as its problem, and every run records it. This contract says what an experiment holds fixed, what it varies, and when a context change counts as an improvement. Terms are defined in the [glossary](../GLOSSARY.md).

## What is held fixed and what varies

- The fixture's filesystem is S = (B, s). B is everything except the context; s is the context.
- The baseline runs s. Each candidate runs s′ = s + Δ, where Δ adds, modifies or deletes context files. A task can compare several candidates, each with its own Δ, with one set of baseline trials.
- Δ is part of the fixture's first commit, so every variant sees the same uncommitted task change.
- The prompt P, any earlier conversation it continues, the harness X with its session model and settings, and the sandbox policy are the same in every trial. A harness that cannot continue an earlier conversation does not run tasks that have one.

## Target

Let p(s) be the probability that a fresh trial with context s passes. A candidate's Δ helps when:

- p(s′) > p(s), and
- p(s′) ≥ p_target, where p_target is a task's input.

An experiment estimates each p as the observed pass rate of its N trials. With small N these are estimates, so a result is exploratory: it shows what happened in N trials, not a confidence bound on p.

## Steps

1. Build a fresh fixture for each trial of each variant, in a shuffled order.
2. Run the harness with P in a fresh sandbox environment that holds only that fixture. The run leaves a final filesystem T, a final response R and, when the task stops at the agent's first question, that question.
3. Extract the outcome O from T, R and the question: the files, the response or the question the task is about. A session that changed nothing useful still has an outcome to score.
4. Give each outcome a blind ID. A fresh judge model call scores O against the desired outcome D, stated as rubric checks. It sees no session, variant or context.
5. Store every judgment before any is matched to its variant.
6. Compare:
    - A trial passes when every required check passes, so its loss L(O, D), the number of failed required checks, is below δ = 1.
    - Each candidate is accepted when its pass rate is strictly higher than the baseline's and at least p_target.
    - The result also counts, per variant, how many scored trials passed each check, required or not.

### Incomplete trials

- A trial with no outcome, or an outcome with no judgment, is not a failure of the agent.
- Such a trial makes the comparison incomplete, and an incomplete comparison is never accepted.
- A trial whose simulated commands met a call they do not simulate has no outcome: the agent worked in a world other than the task's.

### Resuming a comparison

A comparison that was interrupted or ran out of budget can be resumed:

- Trials it already captured, and their scored judgments, are kept.
- Only the missing trials and judgments run, with the same suite, harness, judge and candidates.
- Every judge call stays blind.
- A task's judgments are all frozen before any is matched to its variant.

## Searching for Δ

An optimization may generate Δ instead of a person writing it.

### Scoring proposals

- Search trials follow steps 1 to 5 for each proposal.
- A search trial scores the fraction of required checks it passed; with no required checks it scores 1.
- A proposal's score is the mean across its search trials.
- Search can select a proposal that passes more required checks even if no trial passes all of them.
- An incomplete search stops without a selected Δ.

### Deciding on a searched Δ

- A search ends by freezing its selected Δ as a candidate; it decides nothing.
- A separate comparison runs that Δ against the baseline, like any hand-written Δ.
- Only fresh trials, each scored as a pass or fail, count toward acceptance.
- A suite searches on its non-holdout tasks and reserves the holdout tasks for comparison.
- A pooled holdout decision requires results for every holdout task, and the candidate must pass strictly more trials than the baseline.

## Data flow

```text
host: fixture (commits → files) ─► sandbox: OpenCode session ─► host: outcome (plain file reads)
                                         │ model calls with the session's credential,
                                         ▼ only to the session model's host
                                   session model provider

host: fixture (commits → files) ─► host: agy session, commands in agy's sandbox ─► host: outcome (plain file reads)
                                         │ agy's own sign-in; evals answers the permission
                                         ▼ requests agy makes
                                   agy model provider

host: blind ID ─► host: judge model call through OpenCode ─► judge model provider ─► host: frozen judgments ─► unblind ─► metrics and decision
```

An OpenCode session reaches only what the sandbox runtime allows. An agy session runs on the host with only its shell commands in agy's sandbox; evals keeps the actions agy asks about to the session's workspace.

## Out of scope

- Judging whole sessions or transcripts.
- Changes to the prompt, the harness or the model.
