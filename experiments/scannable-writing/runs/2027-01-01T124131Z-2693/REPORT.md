# Run 2027-01-01T124131Z-2693

## Problem statement

Agents write dense walls of prose in docs and PR descriptions. They pack several independent facts, rules or steps into long paragraphs and bloated bullets instead of using lists, tables, headings or diagrams.

## Decision

**Pooled holdout: baseline 0/6, `manual` 3/6, GEPA `p4` 1/6.**

- Both candidates pass the pooled holdout rule: strictly more passes than the baseline.
- Neither reaches the 0.8 per-task target on any holdout task.
- The user adopted `manual` into `AGENTS.md`, keeping only its first three bullets.

## Run

| Item | Value |
| --- | --- |
| Compare run | `2027-01-01T124131Z-2693` (baseline, `manual`, GEPA `p4`) |
| GEPA search run | `2027-01-01T121056Z-4709` |
| Starting context | `AGENTS.md` at `0f0a889` |
| Runner | `@vikramsg/evals` 0.5.0 (at `0f0a889`) |
| Harness | `opencode`, model `claude-agent/opus`, agent `build` |
| Judge | `azure/gpt-6.2-sol#high` |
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

The tested candidate, applied to `AGENTS.md` at `0f0a889`. The adopted `AGENTS.md` edit keeps only the first three bullets. It omits "Break up existing prose walls when editing" and "Keep every fact", by the user's choice.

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
