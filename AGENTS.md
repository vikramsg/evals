Ground rules for code in this repository. The [evaluation contract](docs/EVALS_CONTRACT.md) says what the code must do.

- Write actions as functions. Use a class only for state that must persist across calls and that no function argument can carry.
- Define data models as Zod schemas with inferred types.
- Parse external input into discriminated domain types at the outermost boundary. Inner layers stay as pure as possible, follow typestate, and never re-check unparsed shapes.
- Use an established library or official SDK for standard protocols and mechanics. Write your own only when none fits, and state why in the PR description.
- Test with Vitest, one test per distinct observable behaviour. Do not add a test for a change, a schema the library already enforces, or what the type checker proves.
- Keep the default suite fast and in-process. Tests that run the real sandbox, OpenCode or git are opt-in under `tests/real/`, and only where a fake cannot show the behaviour. Time the suites before and after a change.
- Keep each experiment's sanitized run records under `experiments/<name>/runs/<run-id>/`.
- Write no shell scripts: no shell files, embedded shell programs, or wrappers and pipelines in package scripts or recipes. Code is TypeScript.

## Writing for the reader

Write only what the reader of the text needs. Notes, logs and command output you are given are source material, not text to copy.

- READMEs and user docs: say what users install, configure, run and observe. Leave out internal implementation details (source modules, internal architecture, plumbing or runtime mechanics users cannot act on), and point to `--help`, API docs or schemas instead of duplicating reference tables or internal file layouts.
- Pull request descriptions: state what changes, why, and any decisions or assumptions a reviewer must weigh, then summarize each meaningful check and its result in one short line. Leave out raw command output, API dumps, opaque IDs, trivial checks, notes about untouched code, private helper lists and function-by-function diff walks.
- Docs describe the system as it is: no change history ("now", "no longer", what was replaced), PR or review references, or build/test logs.
- Never narrate your process, abandoned attempts, or the notes you were given.

### Structure for scanning

Apply these rules to every reader-facing text—docs, opening summaries, "Why" sections, and PR descriptions:

- **One fact or rule per block:** keep every paragraph, opening overview, and list item to 1–2 short sentences (under ~35–40 words). Never pack 3+ distinct facts, conditions, or steps into one unbroken block.
- **Split compound bullets:** a bold label does not make a multi-sentence bullet scannable. If an item needs 3+ sentences or distinct sub-rules, promote it to a subheading or split into sub-bullets.
- **Match structure to content:** use subheadings for independent topics, bullet lists for distinct rules, numbered lists for sequences, tables for comparisons across cases, and diagrams for flows.

## Ideal Reviewer agent

1. Ideal: Catch real failures (high recall) without flagging noise (high precision).
2. When there’s a trade-off, precision wins: A quieter reviewer that misses some issues is better than a noisy one that blocks PRs on false positives (backwards-compatibility demands, non-existent setups like Jujutsu/submodules, out-of-scope code, speculative edge cases).
