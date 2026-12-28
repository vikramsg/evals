---
name: agent-eval
description: >-
  Use only when the user explicitly asks for an agent eval. Discover or verify changes to agent context, such as AGENTS.md, a skill or REVIEW.md, by comparing hand-written or searched candidates in blind-judged sandboxed OpenCode sessions.
---

# Evaluate agent context

Use `evals --help` to check the CLI is installed. The package's README covers setup and credentials, and its evaluation contract describes what the experiment holds fixed.

1. Find an observed failure using [Inspecting past sessions](references/inspecting-sessions.md). Agree with the user on the tasks, rubric, candidates and target using [Frame the experiment](references/experiment-workflow.md#frame-the-experiment).
2. [Write and check the definition](references/experiment-workflow.md#write-the-definition). Get the user's approval before any paid calibration or run.
3. [Calibrate the judge, pilot the baseline and run the comparison](references/experiment-workflow.md#run).
4. [Record runs that inform the decision](references/experiment-workflow.md#record). Give each run a new record and leave existing records intact.

## Problem statement

State the problem in one or two plain sentences: what agents do wrong, and what the experiment tests. Do not list file paths, optimizer names, or every guardrail in the problem statement.

- **Bad:** "When updating documentation for a code or config change, agents leak implementation notes, internal mechanics, log traces, and over-defensive caveats into committed user-facing files (`README.md`, CLI docs, comments) instead of leaving them in `.agents/implementation-notes/`. This experiment tests whether editing `docs/writing.md` via GEPA stops that leak without dropping keys, commands, setup steps, or blockers."
- **Good:** "Agents write implementation details into user-facing READMEs instead of sticking to how to use the tool. Can updated writing guidance stop that?"
