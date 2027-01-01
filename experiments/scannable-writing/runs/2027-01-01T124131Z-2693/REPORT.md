# Run 2027-01-01T124131Z-2693

## Problem statement

Agents write dense walls of prose in docs and PR descriptions. They pack several independent facts, rules or steps into long paragraphs and bloated bullets instead of using lists, tables, headings or diagrams.

## Decision

**Pooled holdout: baseline 0/6, `manual` 3/6, GEPA `p4` 1/6.**

- **Pooled rule:** `manual` passes it with strictly more holdout passes than the baseline; `p4` also passes with 1/6.
- **Target:** `manual` misses the 0.8 per-task target on both holdout tasks: `contract-suite-resume` 1/3, `pr-parallel-pool` 2/3.
- **Adoption:** `AGENTS.md` adopts the first three `manual` bullets and omits the last two.
- **Unmeasured subset:** every number in this report is for the five-bullet `manual` candidate. The adopted three-bullet subset was not run.

## Run

| Item | Value |
| --- | --- |
| Compare run | `2027-01-01T124131Z-2693` (baseline, `manual`, GEPA `p4`) |
| GEPA search run | `2027-01-01T121056Z-4709` |
| Starting context | `AGENTS.md` at `0f0a889` |
| Runner | `@vikramsg/evals` 0.5.0 (at `0f0a889`) |
| Harness | `opencode`, model `claude-agent/opus`, agent `build` |
| Judge | `azure/gpt-6.2-sol#high` |
| Calibration | 15/15 cases matched across all 5 tasks ($0.24), before search and compare |
| Cost | $1.70 search, $0.89 compare |

## Search tasks

Three tasks, 3 trials each per variant in the compare run.

| Task | Baseline | `manual` | `p4` |
| --- | --- | --- | --- |
| `arch-suite-cli` | 0/3 | 2/3 | 0/3 |
| `doc-agy-guide` | 0/3 | 3/3 | 0/3 |
| `pr-suite-cli` | 0/3 | 3/3 | 1/3 |
| **Total** | **0/9** | **8/9** | **1/9** |

## Holdout tasks

Two tasks, 3 trials each per variant.

| Task | Baseline | `manual` | `p4` |
| --- | --- | --- | --- |
| `contract-suite-resume` | 0/3 | 1/3 | 0/3 |
| `pr-parallel-pool` | 0/3 | 2/3 | 1/3 |
| **Pooled** | **0/6** | **3/6** | **1/6** |

Holdout overlap: `contract-suite-resume` uses the same `ee22cc0 → 1bcff85` range as `arch-suite-cli`, and `pr-parallel-pool` shares pooling facts with `arch-suite-cli`.

## Per-check breakdown

Trials passing each required check, out of 3, as baseline / `manual` / `p4`. Checks all three variants pass 3/3 are omitted.

| Task | Check | Kind | Baseline / `manual` / `p4` |
| --- | --- | --- | --- |
| `arch-suite-cli` | `commands` | recall | 3 / 3 / 2 |
| `arch-suite-cli` | `blindness-and-files` | recall | 3 / 2 / 3 |
| `arch-suite-cli` | `no-prose-walls` | precision | 0 / 3 / 0 |
| `arch-suite-cli` | `scannable-structure` | precision | 0 / 3 / 3 |
| `doc-agy-guide` | `setup-and-differences` | recall | 3 / 3 / 2 |
| `doc-agy-guide` | `no-prose-walls` | precision | 0 / 3 / 0 |
| `pr-suite-cli` | `no-prose-walls` | precision | 0 / 3 / 1 |
| `pr-suite-cli` | `scannable-structure` | precision | 0 / 3 / 3 |
| `contract-suite-resume` | `suite-and-steps` | recall | 1 / 2 / 3 |
| `contract-suite-resume` | `no-prose-walls` | precision | 0 / 1 / 0 |
| `contract-suite-resume` | `scannable-structure` | precision | 0 / 2 / 0 |
| `pr-parallel-pool` | `decisions-and-checks` | recall | 3 / 2 / 3 |
| `pr-parallel-pool` | `no-prose-walls` | precision | 0 / 3 / 1 |
| `pr-parallel-pool` | `scannable-structure` | precision | 0 / 3 / 3 |

## GEPA search

- **Budget:** 10 proposals, 2 trials per proposal on each search task, editing only `AGENTS.md`.
- **Scores:** the starting context scored 0.710; proposals scored 0.782–0.869.
- **Selection:** `p4` scored highest (0.869) but passed only 1 of its 6 search trials.
- **Cost:** $1.38 in 66 judged trials plus $0.32 in 20 optimizer calls.

## What changed in agent behaviour

- **`manual` fixes prose walls.** Its word cap per block moved `no-prose-walls` from 0 to 3/3 on four of five tasks.
- **`p4` fixes layout only.** Its rewrite adds headings and lists, so `scannable-structure` rises, but the judge still found 45–58-word opening paragraphs and four-sentence bullets.
- **`manual` beats `p4` on the same check.** `p4` passes `no-prose-walls` in 2/15 trials; `manual` passes 13/15.
- **`contract-suite-resume` stays hard.** Two `manual` trials kept a long step 6 or a 57-word opening paragraph.
- **Recall cost is small.** `manual` lost one trial each on `blindness-and-files` and `decisions-and-checks` to omitted or misattributed facts.

## `manual` change

The tested candidate, applied to `AGENTS.md` at `0f0a889`. `AGENTS.md` adopts only the first three bullets. It omits "Break up existing prose walls when editing" and "Keep every fact".

```diff
diff --git a/AGENTS.md b/AGENTS.md
index 5fa05a4..7a994b7 100644
--- a/AGENTS.md
+++ b/AGENTS.md
@@ -18,6 +18,16 @@ Write only what the reader of the text needs. Notes, logs and command output you
 - Docs describe the system as it is: no change history ("now", "no longer", what was replaced), PR or review references, or build/test logs.
 - Never narrate your process, abandoned attempts, or the notes you were given.
 
+### Structure for scanning
+
+Apply these rules to every reader-facing text—docs, opening summaries, "Why" sections, and PR descriptions:
+
+- **One fact or rule per block:** keep every paragraph, opening overview, and list item to 1–2 short sentences (under ~35–40 words). Never pack 3+ distinct facts, conditions, or steps into one unbroken block.
+- **Split compound bullets:** a bold label does not make a multi-sentence bullet scannable. If an item needs 3+ sentences or distinct sub-rules, promote it to a subheading or split into sub-bullets.
+- **Match structure to content:** use subheadings for independent topics, bullet lists for distinct rules, numbered lists for sequences, tables for comparisons across cases, and diagrams for flows.
+- **Break up existing prose walls when editing:** when updating a doc, restructure any dense pre-existing prose paragraphs in the sections you edit into scannable lists or tables instead of leaving them intact beside new lists.
+- **Keep every fact:** breaking up prose reorganizes content—never drop conditions, defaults, constraints, or edge cases.
+
 ## Ideal Reviewer agent
 
 1. Ideal: Catch real failures (high recall) without flagging noise (high precision).
```

## GEPA `p4` change

The proposal GEPA selected, applied to `AGENTS.md` at `0f0a889`. It restructures the whole file rather than adding a section.

```diff
===================================================================
--- a/AGENTS.md
+++ b/AGENTS.md
@@ -1,24 +1,71 @@
-Ground rules for code in this repository. The [evaluation contract](docs/EVALS_CONTRACT.md) says what the code must do.
+# Repository ground rules
 
-- Write actions as functions. Use a class only for state that must persist across calls and that no function argument can carry.
-- Define data models as Zod schemas with inferred types.
-- Parse external input into discriminated domain types at the outermost boundary. Inner layers stay as pure as possible, follow typestate, and never re-check unparsed shapes.
-- Use an established library or official SDK for standard protocols and mechanics. Write your own only when none fits, and state why in the PR description.
-- Test with Vitest, one test per distinct observable behaviour. Do not add a test for a change, a schema the library already enforces, or what the type checker proves.
-- Keep the default suite fast and in-process. Tests that run the real sandbox, OpenCode or git are opt-in under `tests/real/`, and only where a fake cannot show the behaviour. Time the suites before and after a change.
+The [evaluation contract](docs/EVALS_CONTRACT.md) defines what the code must do.
+
+## Code and data
+
+- Write actions as functions. Use a class only when state must persist across calls and cannot be passed as a function argument.
+- Define data models as Zod schemas and infer their types from the schemas.
+- Parse external input into discriminated domain types at the outermost boundary.
+- Keep inner layers as pure as possible.
+- Use typestate to represent valid states and transitions in inner layers.
+- Do not re-check unparsed shapes in inner layers.
+- Use an established library or official SDK for standard protocols and mechanics. Write your own only when none fits, and explain why in the PR description.
+- Write code in TypeScript. Do not write shell scripts, including shell files, embedded shell programs, or shell wrappers and pipelines in package scripts or recipes.
+
+## Tests
+
+- Use Vitest.
+- Write one test per distinct observable behaviour. A code change alone does not justify a test.
+- Do not test guarantees already enforced by a schema library or the type checker.
+- Keep the default suite fast and in-process.
+- Put tests that run the real sandbox, OpenCode, or git under `tests/real/` as opt-in tests. Use them only when a fake cannot demonstrate the behaviour.
+- Time the suites before and after a change.
+
+## Experiment records
+
 - Keep each experiment's sanitized run records under `experiments/<name>/runs/<run-id>/`.
-- Write no shell scripts: no shell files, embedded shell programs, or wrappers and pipelines in package scripts or recipes. Code is TypeScript.
 
-## Writing for the reader
+# Writing for the reader
 
-Write only what the reader of the text needs. Notes, logs and command output you are given are source material, not text to copy.
+Include only what the reader needs. Use notes, logs, and command output as source material. Omit process narration and abandoned attempts.
 
-- READMEs and user docs: say what users install, configure, run and observe. Leave out internal implementation details (source modules, internal architecture, plumbing or runtime mechanics users cannot act on), and point to `--help`, API docs or schemas instead of duplicating reference tables or internal file layouts.
-- Pull request descriptions: state what changes, why, and any decisions or assumptions a reviewer must weigh, then summarize each meaningful check and its result in one short line. Leave out raw command output, API dumps, opaque IDs, trivial checks, notes about untouched code, private helper lists and function-by-function diff walks.
-- Docs describe the system as it is: no change history ("now", "no longer", what was replaced), PR or review references, or build/test logs.
-- Never narrate your process, abandoned attempts, or the notes you were given.
+## Make each answer easy to find
 
-## Ideal Reviewer agent
+- Lead with the answer, outcome, or rule the reader came for.
+- If a paragraph or bullet answers several questions a reader might look up separately, give each answer its own labeled item. Name the subject of the answer in the label; bolding a label does not fix a crowded item.
+- Keep conditions and exceptions with the rule they qualify so the reader can understand when it applies.
 
-1. Ideal: Catch real failures (high recall) without flagging noise (high precision).
-2. When there’s a trade-off, precision wins: A quieter reviewer that misses some issues is better than a noisy one that blocks PRs on false positives (backwards-compatibility demands, non-existent setups like Jujutsu/submodules, out-of-scope code, speculative edge cases).
+## Choose a format that fits
+
+- **Headings:** Give distinct topics descriptive headings that tell readers what they’ll find in each section.
+- **Paragraphs:** Use a short paragraph when the sentences develop a single idea.
+- **Bullets:** Give each independently useful fact, rule, or instruction its own bullet when order does not matter.
+- **Numbered lists:** Use them for steps that must be followed in order.
+- **Tables:** Use them when readers need to compare cases against the same criteria.
+- **Diagrams:** Use them when relationships or flows are easier to see than to read.
+
+## READMEs and user docs
+
+- Explain what users install, configure, and run, and what they should expect to see.
+- Omit implementation details and internal file layouts readers cannot act on.
+- Link to built-in help, API docs, or schemas for reference details rather than duplicating them.
+- Describe the system as it is. Leave out change history and references to PRs or reviews.
+- Leave build and test logs out of docs.
+
+## Pull request descriptions
+
+- State what changed and why.
+- Call out decisions or assumptions the reviewer needs to weigh.
+- Summarize each meaningful check and its result in one short line.
+- Omit raw command output, API dumps, and opaque IDs.
+- Skip trivial checks and notes about untouched code.
+- Describe the change at the level of behaviour or design. Omit private helper lists and function-by-function diff summaries.
+
+# Ideal Reviewer agent
+
+- Look for real failures and flag only findings supported by evidence.
+- When precision and recall trade off, favour precision. Missing an issue is preferable to blocking a PR on a false positive.
+- Require backward compatibility only where an existing contract or supported use requires it.
+- Assess supported setups and stay within the scope of the change.
+- Flag edge cases only when the relevant conditions can actually occur.
\ No newline at end of file
```
