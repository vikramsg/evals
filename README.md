# Evals

[![npm version](https://img.shields.io/npm/v/%40vikramsg%2Fevals?color=brightgreen)](https://www.npmjs.com/package/@vikramsg/evals) [![CI](https://img.shields.io/github/actions/workflow/status/vikramsg/evals/ci.yml?branch=main&label=CI)](https://github.com/vikramsg/evals/actions/workflows/ci.yml) [![License](https://img.shields.io/github/license/vikramsg/evals?color=brightgreen)](LICENSE)

Evaluate agent context files like AGENTS.md and SKILL.md. The evaluations are targeted to optimize precision over recall.

The [evaluation contract](docs/EVALS_CONTRACT.md) defines the method and the [glossary](GLOSSARY.md) its terms.

## Install

```sh
npm install -g @vikramsg/evals
```

## Credentials

- Judge and optimizer calls go through OpenCode, so `opencode auth login` for the provider of the judge model (`model` in the config, or `--judge`) is required before running experiments.
- OpenCode sessions on `claude-agent` sign in with Claude Code (`claude auth login`), not OpenCode.
  - For longer runs, set `EVALS_CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`.
- OpenCode sessions on other providers need:
  - An API key stored in OpenCode; OAuth sign-ins are refused.
  - A `baseURL` or Azure `resourceName` in the global OpenCode config, `~/.config/opencode/opencode.json` or `.jsonc`.
- agy sessions need `agy` on `PATH` and signed in (`agy acp --login`).

## Session isolation

- OpenCode sessions run in Anthropic's sandbox runtime: each reads and writes only its own session directories and reaches only its model provider's host.
- agy sessions run on the host in a fresh workspace, with only their shell commands sandboxed; see [the agy harness](docs/agy.md).

## Run an experiment

- A benchmark is a TypeScript module whose default export takes `git` and returns the problem, the tasks with their rubrics and calibration cases, and optionally a holdout and a search.
- A candidate is a context change in a `.json` file or a `.patch` or `.diff` unified diff.

```sh
evals pilot ./benchmark.ts --budget-usd 2                    # run the baseline alone
evals calibrate ./benchmark.ts --budget-usd 1                # check the judge on the benchmark's calibration cases
evals search ./benchmark.ts --budget-usd 15                  # search for a candidate on the non-holdout tasks
evals compare ./benchmark.ts --candidate manual=./manual.patch --candidate gepa=./candidate.json --budget-usd 15
evals compare ./benchmark.ts --candidate manual=./manual.patch --budget-usd 15 --resume <run-id>   # continue an interrupted or budget-stopped run, keeping its judged trials
```

- `search` writes the change it selects as `candidate.json` and `candidate.patch` in its run directory, for `compare` to take.

See `evals <command> --help` for flags and [API](#api) for routes and JSON Schemas.

See [experiments](experiments/README.md) for this repository's own context evaluations and recorded runs.

## Config

Commands read `~/.config/evals/config.json` or `$XDG_CONFIG_HOME/evals/config.json`. Paths in it are relative to the file.

```json
{
  "repo": "/path/to/worktree",
  "runsDir": "artifacts",
  "model": { "providerID": "azure", "id": "gpt-6.2-sol" },
  "harnesses": {
    "opencode": { "kind": "opencode", "model": { "providerID": "claude-agent", "id": "opus" }, "agent": "build" },
    "agy": { "kind": "agy", "model": "gemini-4-neon-high" }
  },
  "defaultHarness": "opencode"
}
```

- `repo` is the fixture worktree, by default the Git root of the current directory.
- `runsDir` is where runs are written, by default `.evals/runs` in `repo`.
- `model` is the judge and optimizer model.
- `harnesses` names the agents task sessions can run in; each profile may set `concurrency`:
  - `kind: "opencode"` runs OpenCode with an OpenCode model and agent.
  - `kind: "agy"` runs the Antigravity CLI with an agy model ID. agy cannot continue earlier turns, so tasks with a `seed` need OpenCode.
- `defaultHarness` is the profile sessions run on; when unset, they run on the OpenCode profile (the one named `opencode` if there are several).
- Select another file with `evals --config <file>` or `EVALS_CONFIG`.
- `EVALS_REPO` and `EVALS_RUNS_DIR` override the file; flags override both.

## Bundled skill

```sh
evals skill install agent-eval   # install into .agents/skills
```

See `evals skill --help` for flags and subcommands.

## API

Every action is a route under `/api/`; `pilot`, `compare`, `search`, `calibrate` and `skill` are shortcuts for them.

```sh
evals api get /api/doc                               # every route and its JSON Schemas
evals api get /api/schemas/benchmark                 # the benchmark schema
evals api get /api/runs/<id>/tasks/<taskId>/trials   # a task's trials: outcomes and judgments
evals api post /api/runs/pilot --data @pilot.json    # the same as evals pilot, from a JSON body
```

See `evals api --help` for flags.

## Develop

The [architecture](docs/ARCHITECTURE.md) shows the `/api/` boundary and how the commands share one judging path. `pnpm lint` checks the [enforced rules](docs/enforced-rules.md).

```sh
pnpm typecheck
pnpm lint
pnpm test        # fast, in-process fakes
pnpm test:real   # real sandbox and OpenCode against a fake model; no paid calls
pnpm evals <command>  # run the CLI from source
```

## Acknowledgements

The GEPA optimizer follows the implementation in [Ax](https://github.com/ax-llm/ax).
