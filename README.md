# Evals

[![npm version](https://img.shields.io/npm/v/%40vikramsg%2Fevals?color=brightgreen)](https://www.npmjs.com/package/@vikramsg/evals) [![CI](https://img.shields.io/github/actions/workflow/status/vikramsg/evals/ci.yml?branch=main&label=CI)](https://github.com/vikramsg/evals/actions/workflows/ci.yml) [![License](https://img.shields.io/github/license/vikramsg/evals?color=brightgreen)](LICENSE)

Evaluate agent context files like AGENTS.md and SKILL.md.
The evaluations are targeted to optimize precision over recall.

The [evaluation contract](docs/EVALS_CONTRACT.md) defines the method and the [glossary](GLOSSARY.md) its terms.

## Install

Requires Node.js >= 26.8.1 and pnpm >= 12.29.0 (see [`package.json`](package.json)).

On Linux, `bwrap`, `socat` and `rg` must be in a system tool directory on `PATH`, such as `/usr/bin`, and unprivileged user namespaces must be allowed.

## Credentials

- The harness used is `opencode` so `opencode auth login` is required before running experiments.
- `claude-agent` sessions sign in with Claude Code (`claude auth login`), not OpenCode; for longer runs, set `EVALS_CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`.
- Other session providers need an API key stored in OpenCode (OAuth sign-ins are refused), and a `baseURL` or Azure `resourceName` in the global OpenCode config, `~/.config/opencode/opencode.json` or `.jsonc` (under `$XDG_CONFIG_HOME` when set to an absolute path).

## Run an experiment

```sh
evals run ./experiment.ts --budget-usd 15          # run an experiment
evals calibrate ./calibration.json --budget-usd 1  # calibrate a judge
```

See `evals <command> --help` for flags, and `evals api get /api/schema/definition` and `evals api get /api/doc` for the definition and calibration schemas.

## Config

`run` and `evals api` read `~/.config/evals/config.json` (under `$XDG_CONFIG_HOME` when set to an absolute path). Paths in it are relative to the file.

```json
{ "repo": "/path/to/worktree", "runsDir": "artifacts" }
```

- Select another file with `evals --config <file>` or `EVALS_CONFIG`.
- `EVALS_REPO` and `EVALS_RUNS_DIR` override the file; flags override both.

## Bundled skill

`evals skill install agent-eval` installs the skill into `.agents/skills`; use `--global` for `~/.agents/skills`, `--dir <path>` for another directory and `--force` to replace an install. `evals skill list`, `show agent-eval` and `path agent-eval` list, print and locate it.

## API

```sh
evals api get /api/doc                     # routes and JSON Schemas
evals api get /api/schema/definition       # the definition's JSON Schema
evals api get /api/run                     # list runs
evals api get /api/run/<id>                # one run
evals api get /api/run/<id>/result         # its results; --out <dir> reads another runs directory
evals api post /api/judge --data @case.json            # judge one case (paid)
evals api post /api/calibrate --data @calibrate.json   # calibrate a judge (paid)
```

`--data` takes inline JSON, `@file` or `-` for stdin.

## Develop

The [architecture](docs/ARCHITECTURE.md) shows how the commands share one judging path.

```sh
pnpm typecheck
pnpm lint
pnpm test        # fast, in-process fakes
pnpm test:real   # real sandbox and OpenCode against a fake model; no paid calls
pnpm evals <command>  # run the CLI from source
```
