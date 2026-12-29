# The agy harness

How task sessions on the `agy` harness differ from sessions on `opencode`, and how to keep `agy` runs to a minimum when testing and evaluating. Terms are defined in the [glossary](../GLOSSARY.md).

## Running a task on agy

`agy` must be installed on `PATH` and signed in, with a cached login. Select it in a definition's execution harness:

```ts
execution: { harness: { kind: "agy", model: "<slug>", permissions: [...] }, fixture: ... }
```

## How agy differs from opencode

| | `opencode` | `agy` |
| --- | --- | --- |
| Where the harness runs | Inside an SRT sandbox with an empty `HOME` | On the host, with the host `HOME` |
| What is sandboxed | The whole harness | Only shell commands, in `agy`'s OS sandbox |
| File tools and `harness.permissions` | Enforced by the sandbox and OpenCode | Enforced by permission policy |
| Session credential | OpenCode session auth | The user's cached `agy` login |
| `seed` history | Supported | Not supported |

- Permission policy denies paths outside the workspace, `~/.gemini/`, unsandboxed commands, MCP tools and URLs.
- Because `agy` runs with the host `HOME`, global `~/.gemini/` config such as hooks or skills can still load, even though the agent cannot read `~/.gemini/`. Keep that config out of the way of an eval, or account for it as part of the harness.
- Judgment and optimization call `environment.model` through OpenCode.
- Stop conditions (`file-created`, `question`), timeouts and step caps end the session cleanly, so a stopped session still leaves an outcome to score.

## Minimizing agy usage

`agy` sessions draw on the user's account quota and run on the host with the host `HOME`, so run as few as an answer needs.

### Testing

Live automated tests in `tests/real/` run OpenCode only, never `agy`.

### Evals: the proxy loop

Calibration, search and comparison take many sessions. Run them on a proxy: another harness and model whose baseline reproduces the same failure as `agy`. Spend `agy` sessions only at the two ends:

1. **Match the baseline.** Run a small baseline on `agy` and on the proxy, for example an OpenCode model. Continue only if both show the same failure mode.
2. **Optimize on the proxy.** Run calibration, search (GEPA or ACE) and comparison runs on the proxy.
3. **Validate on `agy`.** Run the selected Δ against the baseline on `agy`. A gain on the proxy counts for `agy` only when this run confirms it.
