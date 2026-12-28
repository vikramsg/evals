# Evals

[![npm version](https://img.shields.io/npm/v/%40vikramsg%2Fevals?color=brightgreen)](https://www.npmjs.com/package/@vikramsg/evals) [![CI](https://img.shields.io/github/actions/workflow/status/vikramsg/evals/ci.yml?branch=main&label=CI)](https://github.com/vikramsg/evals/actions/workflows/ci.yml) [![License](https://img.shields.io/github/license/vikramsg/evals?color=brightgreen)](LICENSE)

Tests whether changing only an agent's context, such as one `AGENTS.md` paragraph, makes fresh OpenCode sessions pass a task more often. Each experiment runs the starting context and one or more candidate contexts in isolated sandboxes, has a blind judge score every outcome and compares each candidate's pass rate with the starting context's. A sandbox's network reaches only the session model's API host, and tools inside it can read that provider's credential. The [evaluation contract](docs/EVALS_CONTRACT.md) defines the method and the [glossary](GLOSSARY.md) its terms.

## Install

Requires Node.js >= 26.8.1 and pnpm >= 12.29.0 (see [`package.json`](package.json)).

- **In a project:** `pnpm add -D @vikramsg/evals` installs the `evals` command and its TypeScript types.
- **From a clone:** run `pnpm install`, then `pnpm exec node src/cli.ts <command>` wherever this page says `evals <command>`.

On Linux, `bwrap`, `socat` and `rg` must be in a system tool directory on `PATH`, such as `/usr/bin`, and unprivileged user namespaces must be allowed.

## Credentials

- Run `opencode auth login` for the provider of `model`, and of `sessionModel` unless it is `claude-agent`.
- Provider settings, such as `baseURL` or an Azure `resourceName`, come from the global OpenCode config: `~/.config/opencode/opencode.json` or `opencode.jsonc` (under `$XDG_CONFIG_HOME` when set to an absolute path).
- Judge and optimizer calls accept any OpenCode sign-in, including subscriptions.
- `claude-agent` sessions use Claude Code's sign-in on this machine (macOS Keychain, or `~/.claude/.credentials.json` on Linux), which needs more than 5 minutes left. For longer runs, set `EVALS_CLAUDE_CODE_OAUTH_TOKEN` to a token from `claude setup-token`.
- Sessions on any other provider need an API key stored in OpenCode; an OAuth sign-in is refused. They reach only the provider's `baseURL`, else its Azure resource host.

## Run an experiment

```sh
evals run ./experiment.ts --budget-usd 15
```

| Flag | Effect | Default |
| --- | --- | --- |
| `--repo <path>` | Fixture worktree | Config `repo`, else Git root of the current directory |
| `--out <dir>` | Runs directory | Config `runsDir`, else `.evals/runs/` in the worktree |
| `--only <task>` | Run one task | All tasks |
| `--trials <n>` | Trials per variant, for a pilot | From the definition |
| `--candidate <name>` | Compare only this candidate; repeatable | All candidates |
| `--baseline-only` | Run no candidate, to measure the baseline | Off |
| `--concurrency <n>` | Sessions and judgments at once | 2 for `claude-agent` sessions, 3 otherwise |
| `--budget-usd <amount>` | Required. Once recorded cost passes it, no new work starts; running work finishes | None |

- Cost is what OpenCode reports. Unpriced and subscription models report $0 and never count toward the budget.
- Each session stops after 30 minutes, each judgment after 15, and the agent takes at most 200 model steps per prompt.
- A run writes `run.json`, `run.log` and per-task results under `<runs dir>/<run id>`; read them with `evals api`.

### Definitions

A definition is a module whose `default` export is `(git: Git) => Promise<DefinitionInput>`, where `git` runs Git in the fixture repository. Import `DefinitionInput` and `Git` from `@vikramsg/evals` to typecheck it. [`src/models.ts`](src/models.ts) documents every field.

| Field | Holds |
| --- | --- |
| `environment` | `model` for judge and optimizer calls, as `{ "providerID", "id", "variant"? }`; optional `sessionModel` for task sessions, such as `{ "providerID": "claude-agent", "id": "opus" }` |
| `execution` | Session agent and permissions, and the fixture: base and change commits, excluded paths, base edits, optional `upstreamRepositories` |
| `judgment` | Optional judge-only reference, such as the accepted commit |
| `tasks.<id>.execution` | Prompt, withheld paths, outcome to capture and `candidates` |
| `tasks.<id>.execution.stopCondition` | Stop the session when a file is created or the agent asks a question |
| `tasks.<id>.execution.seed` | Earlier conversation turns the session starts from |
| `tasks.<id>.execution.bin`, `simulationErrorPaths` | A workspace directory of command scripts put first on `PATH`, and files whose existence voids a trial |
| `tasks.<id>.execution.standIns` | Host-provided stand-in commands, on `PATH` after `bin`, that run a Node module's `main(config, workspace)`. `ghStandIn({ repository, pullRequest })` is a `gh` with no network access whose `gh pr create` writes the pull request to the `pullRequest` file |
| `tasks.<id>.execution.candidates` | Named candidates: a `contextChange`, an `optimization` (GEPA by default, or `optimizer: "ace"`), or `{ "search": "definition" }` |
| `tasks.<id>.judgment` | Rubric: the task as the judge sees it, materials, checks and an example |
| `tasks.<id>.experiment` | Trials per variant and target pass rate |
| `search`, `holdout` | One search across several tasks, and the tasks whose pooled result decides acceptance |

## Calibrate a judge

```sh
evals calibrate ./calibration.json --budget-usd 1
```

| Flag | Effect | Default |
| --- | --- | --- |
| `--only <task>` | Judge one task's cases | All tasks |
| `--case <id>` | Judge only cases with this ID; repeatable | All cases |
| `--concurrency <n>` | Judgments at once | 3 |
| `--budget-usd <amount>` | Required. Stop admitting cases after recording this cost | None |

Prints a JSON result to stdout and exits 1 unless every case matched within budget. Run `evals api get /api/doc` for the calibration file's JSON Schema (under `POST /api/calibrate`'s `suite`).

## Config

`run` and `evals api` read `~/.config/evals/config.json` (under `$XDG_CONFIG_HOME` when set to an absolute path). Paths in it are relative to the file.

```json
{ "repo": "/path/to/worktree", "runsDir": "artifacts" }
```

- Select another file with `evals --config <file>` or `EVALS_CONFIG`.
- `EVALS_REPO` and `EVALS_RUNS_DIR` override the file; flags override both.

## Inspect and calibrate

```sh
evals api get /api/doc                     # routes and JSON Schemas
evals api get /api/run                     # list runs
evals api get /api/run/<id>                # one run
evals api get /api/run/<id>/result         # its results; --out <dir> reads another runs directory
evals api post /api/judge --data @case.json            # judge one case (paid)
evals api post /api/calibrate --data @calibrate.json   # calibrate a judge (paid)
```

`--data` takes inline JSON, `@file` or `-` for stdin.

## Bundled skill

`evals skill install agent-eval` installs the skill into `.agents/skills`; use `--global` for `~/.agents/skills`, `--dir <path>` for another directory and `--force` to replace an install. `evals skill list`, `show agent-eval` and `path agent-eval` list, print and locate it.

## Develop

The [architecture](docs/ARCHITECTURE.md) shows how the commands share one judging path.

```sh
pnpm typecheck
pnpm lint
pnpm test        # fast, in-process fakes
pnpm test:real   # real sandbox and OpenCode against a fake model; no paid calls
```
