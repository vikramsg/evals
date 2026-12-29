# The agy harness

How task sessions on the `agy` harness differ from sessions on `opencode`, and how to keep `agy` runs to a minimum when testing and evaluating. Terms are defined in the [glossary](../GLOSSARY.md).

## How agy differs from opencode

| | `opencode` | `agy` |
| --- | --- | --- |
| Where the harness runs | Inside an SRT sandbox with an empty `HOME` | On the host, as `agy acp --sandbox --process-per-session` with the host `HOME` |
| What is sandboxed | The whole harness | Only shell commands (`run_command`) |
| File tools and `harness.permissions` | Enforced by the sandbox and OpenCode | Enforced by the ACP permission callback |
| Session credential | OpenCode session auth inside the sandbox | The user's cached `agy` login |
| Stopping a turn | Stop conditions, timeouts and step caps | The same, through ACP `session/cancel` |
| `seed` history | Supported | Not supported |

- The permission callback denies file tools (`read_file`, `write_file`) on paths outside the workspace or under `~/.gemini/`, unsandboxed commands, MCP tools and URLs.
- Because `agy` runs with the host `HOME`, global `~/.gemini/` config such as hooks or skills can still load, even though the agent cannot read `~/.gemini/` itself. Keep that config out of the way of an eval, or account for it as part of the harness.
- No API key or OpenCode credential enters the sandbox. Judgment and optimization still call `environment.model` through OpenCode.
- Stop conditions (`file-created`, `question`), timeouts and step caps end the turn cleanly with `session/cancel`, not `SIGTERM`, so the session still leaves an outcome to score.
- A task with a synthetic multi-turn `seed` cannot run on `agy`: ACP has no call to import earlier messages.

## Minimizing agy usage

### Testing

Live automated tests in `tests/real/` run OpenCode only. `agy` ACP behaviour is tested in-process against a fake ACP server, so the default suite never starts `agy`.

### Evals: the proxy-model loop

Full calibration, search and comparison runs take many sessions. Run them on a proxy harness and model, and spend `agy` sessions only at the two ends:

1. **Match the baseline.** Run a small baseline on `agy` and on the proxy, for example an OpenCode model. Continue only if both reproduce the same failure mode.
2. **Optimize on the proxy.** Run calibration, search (GEPA or ACE) and comparison runs on the proxy.
3. **Validate on `agy`.** Run the selected Δ against the baseline on `agy` to confirm the gain transfers.

A gain on the proxy is evidence for `agy` only when step 1 showed the same failure and step 3 confirms it.
