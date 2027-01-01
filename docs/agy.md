# The agy harness

How task sessions on the Antigravity CLI (`agy`) differ from sessions on OpenCode, and how to keep `agy` runs to a minimum when testing and evaluating. Terms are defined in the [glossary](../GLOSSARY.md).

## Running a task on agy

`agy` must be on `PATH` and signed in (`agy acp --login`). Add an agy profile to `harnesses` in the evals config, where `model` is an agy model ID:

```json
{ "harnesses": { "agy": { "kind": "agy", "model": "gemini-4-neon-high" } } }
```

Run a command on it with `--harness agy`, such as `evals pilot ./benchmark.ts --harness agy --budget-usd 1`.

## How agy differs from OpenCode

| | OpenCode | `agy` |
| --- | --- | --- |
| Where the harness runs | In the sandbox runtime, with a fresh home | On the host, with the host `HOME` and network access |
| What is sandboxed | The whole harness | Only shell commands, in `agy`'s no-network `--sandbox` |
| The benchmark's and task's `permissions` | Applied by OpenCode to every action, including edits | Applied to each action `agy` asks about, which excludes workspace edits |
| Session credential | A provider credential stored in OpenCode, or Claude Code sign-in | The user's `agy` sign-in |
| Cost | Counts toward `--budget-usd` | Reported as 0, so never counts toward `--budget-usd` |
| `seed` history | Supported | Not supported |

- `agy` runs in `accept-edits` mode, so it edits files in the workspace without asking, and the benchmark's and task's `permissions` do not apply to those edits.
- For each action `agy` asks about, evals denies paths outside the workspace, `agy`'s data directory `~/.gemini/`, unsandboxed commands, web fetches and MCP tools, then applies the benchmark's and the task's `permissions`.
- Because `agy` runs with the host `HOME`, global `~/.gemini/` config such as hooks or skills can still load, even though the agent cannot read `~/.gemini/`. Keep that config out of the way of an eval, or account for it as part of the harness.
- Judgment and optimization call the judge model through OpenCode.
- `agy` sessions appear in the user's `agy` history.

## Minimizing agy usage

`agy` sessions draw on the user's account quota, run on the host with the host `HOME`, and are not capped by `--budget-usd`, so run as few as an answer needs. Live automated tests in `tests/real/` run OpenCode only, never `agy`.

Calibration, search and comparison take many sessions. Run them on a proxy: another harness and model whose baseline reproduces the same failure as `agy`. Spend `agy` sessions only at the two ends:

1. **Match the baseline.** Run `evals pilot` on `agy` and on the proxy, for example an OpenCode model, in parallel. Continue only if both show the same failure mode.
2. **Optimize on the proxy.** Run calibration, search and comparison runs on the proxy.
3. **Validate on `agy`.** Run `evals compare --harness agy` with the selected Δ against the baseline. A gain on the proxy counts for `agy` only when this run confirms it.
