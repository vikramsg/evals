Ground rules for code in this repository. The [evaluation contract](docs/EVALS_CONTRACT.md) says what the code must do.

- Write actions as functions. Use a class only for state that must persist across calls and that no function argument can carry.
- Define data models as Zod schemas with inferred types. They validate and serialize; business logic lives in the functions that act on them.
- Parse external input into discriminated domain types at the outermost boundary. Inner layers stay as pure as possible, follow typestate, and never re-check unparsed shapes.
- Use an established library or official SDK for standard protocols and mechanics. Write your own only when none fits, and state why in the PR description.
- Test with Vitest, one test per distinct observable behaviour. Do not add a test for a change, a schema the library already enforces, or what the type checker proves.
- Keep the default suite fast and in-process, with fakes passed in as arguments. Tests that run the real sandbox, OpenCode or git are opt-in under `tests/real/`, and only where a fake cannot show the behaviour. Time the suites before and after a change.
- Put each experiment in `experiments/<name>/experiment.ts`, importing only the public API, with its sanitized run records under `experiments/<name>/runs/<run-id>/`. Add no other scripts.
- Write no shell scripts: no shell files, embedded shell programs, wrappers or pipelines in package scripts or recipes. Code is TypeScript and starts programs with argument arrays.

## Writing for the reader

Write only what the reader of the text needs. Notes, logs and command output you are given are source material, not text to copy.

- READMEs and user docs: say what users install, configure, run and observe. Leave out internal implementation details (source modules, internal architecture, plumbing or runtime mechanics users cannot act on), and point to `--help`, API docs or schemas instead of duplicating reference tables or internal file layouts.
- Pull request descriptions: state what changes, why, and any decisions or assumptions a reviewer must weigh, then summarize each meaningful check and its result in one short line. Leave out raw command output, API dumps, opaque IDs, trivial checks, notes about untouched code, private helper lists and function-by-function diff walks.
- Docs describe the system as it is: no change history ("now", "no longer", what was replaced), PR or review references, or build/test logs.
- Never narrate your process, abandoned attempts, or the notes you were given.

## Ideal Reviewer agent

1. Ideal: Catch real failures (high recall) without flagging noise (high precision).
2. When there’s a trade-off, precision wins: A quieter reviewer that misses some issues is better than a noisy one that blocks PRs on false positives (backwards-compatibility demands, non-existent setups like Jujutsu/submodules, out-of-scope code, speculative edge cases).
