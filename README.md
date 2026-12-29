# Evals

[![npm version](https://img.shields.io/npm/v/%40vikramsg%2Fevals?color=brightgreen)](https://www.npmjs.com/package/@vikramsg/evals) [![CI](https://img.shields.io/github/actions/workflow/status/vikramsg/evals/ci.yml?branch=main&label=CI)](https://github.com/vikramsg/evals/actions/workflows/ci.yml) [![License](https://img.shields.io/github/license/vikramsg/evals?color=brightgreen)](LICENSE)

Evaluate agent context files like AGENTS.md and SKILL.md. The evaluations are targeted to optimize precision over recall.

The [evaluation contract](docs/EVALS_CONTRACT.md) defines the method and the [glossary](GLOSSARY.md) its terms.

## Install

```sh
npm install -g @vikramsg/evals
```

## Credentials

- Judge and optimizer calls go through OpenCode, so `opencode auth login` for the provider of `environment.model` is required before running experiments.
- A definition's `execution.harness` picks the agent task sessions run in: OpenCode (`kind: "opencode"`) or the Antigravity CLI (`kind: "agy"`).
- OpenCode sessions on `claude-agent` sign in with Claude Code (`claude auth login`), not OpenCode; for longer runs, set `EVALS_CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`.
- OpenCode sessions on other providers need an API key stored in OpenCode (OAuth sign-ins are refused), and a `baseURL` or Azure `resourceName` in the global OpenCode config, `~/.config/opencode/opencode.json` or `.jsonc`.
- agy sessions need `agy` on `PATH` and signed in (`agy acp --login`). They report no cost, so they never count toward `--budget-usd`.

## Session isolation

- OpenCode sessions run in Anthropic's sandbox runtime: each reads and writes only its own session directories and reaches only its model provider's host.
- agy sessions run on the host under agy's own `--sandbox`, in a fresh workspace. agy asks before reading or writing outside it, and evals refuses every such request, anything under `~/.gemini`, web fetches, MCP tools, URLs, commands that ask to leave agy's sandbox and whatever the harness's `permissions` deny. agy's network access is not restricted, and its sessions appear in your agy history.

## Run an experiment

```sh
evals run ./experiment.ts --budget-usd 15          # run an experiment
evals calibrate ./calibration.json --budget-usd 1  # calibrate a judge
```

See `evals <command> --help` for flags, and `evals api get /api/schema/definition` and `evals api get /api/doc` for the definition and calibration schemas.

See [experiments](experiments/README.md) for this repository's own context evaluations and recorded runs.

## Config

`evals run` and `evals api` read `~/.config/evals/config.json` or `$XDG_CONFIG_HOME/evals/config.json`. Paths in it are relative to the file.

```json
{ "repo": "/path/to/worktree", "runsDir": "artifacts" }
```

- Select another file with `evals --config <file>` or `EVALS_CONFIG`.
- `EVALS_REPO` and `EVALS_RUNS_DIR` override the file; flags override both.

## Bundled skill

```sh
evals skill install agent-eval   # install into .agents/skills
```

See `evals skill --help` for flags and subcommands.

## API

```sh
evals api get /api/doc               # routes and JSON Schemas
evals api get /api/run               # list runs
evals api get /api/run/<id>/result   # one run's results
```

See `evals api --help` for `--out` and `--data`.

## Develop

The [architecture](docs/ARCHITECTURE.md) shows how the commands share one judging path.

```sh
pnpm typecheck
pnpm lint
pnpm test        # fast, in-process fakes
pnpm test:real   # real sandbox and OpenCode against a fake model; no paid calls
pnpm evals <command>  # run the CLI from source
```
