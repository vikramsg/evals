# Enforced rules

`pnpm lint` checks these rules.

| Rule | What it prevents | Enforced by |
| --- | --- | --- |
| No `exec` or `execSync` from `child_process` | Commands run through a shell | oxlint `no-restricted-imports` |
| No `shell` option other than `false` | Shell command lines through `spawn` or `execFile` | ast-grep `no-shell-option` |
| Functions in `src/` and test helpers stay within the complexity, length, depth and callback nesting limits in `oxlint.config.ts` | Large, deeply nested functions | oxlint `complexity`, `max-lines-per-function`, `max-depth`, `max-nested-callbacks` |
| No function defined inside another in `src/` or test helpers, except callbacks passed inline, object methods and returned functions | Closures that hide what a helper depends on | ast-grep `no-nested-functions` |
| Functions in `src/` stay within the `max-params` limit in `oxlint.config.ts` | Long positional argument lists | oxlint `max-params` |
| No boolean parameter on an exported function in `src/` | Flag arguments | ast-grep `no-boolean-parameters` |
| No type assertion in `src/` except `as const` | Casts in place of parsing or narrowing | oxlint `typescript/consistent-type-assertions` |
| `JSON.parse` only in `src/json.ts` | JSON values used without a schema | oxlint `no-restricted-properties` |
| `process.env` only in `src/cli.ts`, `src/config.ts` and `src/harness/credentials.ts` | Environment reads inside the package | oxlint `no-restricted-properties` |
| Schema modules hold no functions except schema callbacks | Logic in data models | oxlint `schemas/pure` |
| Schema modules import only `zod` and other schema modules | I/O, CLI and SDK code in data models | dependency-cruiser `schemas-import-only-schemas` |
| The agy and OpenCode harnesses do not import each other | Coupled harnesses | dependency-cruiser `agy-not-opencode`, `opencode-not-agy` |
| Modules outside `src/harness/` import only `src/harness/index.ts` from it | Code that bypasses the harness interface | dependency-cruiser `harness-internals-through-harness` |
| `src/benchmark/`, `src/judge/`, `src/harness/` and `src/optimize/` do not import `src/runs/` | Domain modules coupled to run orchestration | dependency-cruiser `domains-not-runs` |
| Only `src/cli.ts` and `src/api/` import `src/cli.ts` or `src/api/`, and `src/cli.ts` imports only `src/api/index.ts` from it | Modules that reach back into the entrypoints, or a CLI that bypasses the API | dependency-cruiser `entrypoints-not-imported`, `cli-through-api-index` |
| No import cycles, type-only imports included | Modules that depend on themselves | oxlint `import/no-cycle`, dependency-cruiser `no-circular` |
| No `vi.mock`, `vi.doMock`, `vi.stubEnv`, `vi.stubGlobal` or `vi.spyOn` in tests | Patching modules and globals instead of passing fakes | oxlint `no-restricted-properties` |
| Tests assert, are enabled, have unique titles and use `expect` correctly | Tests that pass without checking anything | oxlint `vitest/*` |
| Only `experiments/<name>/experiment.ts` under `experiments/` | Ad hoc experiment scripts | oxlint `experiments/only-experiment-file` |
| Experiments import only `../../src/index.ts`, and neither `child_process` nor `parseArgs` | Experiments that reach package internals or rebuild the CLI | oxlint `no-restricted-imports` |
| No unused files, dependencies, exports or types | Dead code | knip (`lint:unused`) |
| No production export that only tests import | Test-only seams that widen a module's interface | knip `--production` (`lint:test-only-exports`) |
| Relative Markdown links resolve to tracked files or directories inside the repository | Broken links in docs | `lint:docs` |
| A skill links only inside its own directory, and never to a README or a directory with one | Links that break once a skill is installed | `lint:docs` |
| The Cloudflare preset's rules | Common bugs and style issues | oxlint `@cloudflare/oxlint-config` |
