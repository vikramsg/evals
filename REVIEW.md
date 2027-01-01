# Review focus

Check these first when reviewing a change, your own or someone else's. [AGENTS.md](AGENTS.md) and [docs/enforced-rules.md](docs/enforced-rules.md) apply; focus on what `pnpm lint` cannot check.

- **Simplification:** judge overhauls against what users need. Flag unnecessary code or doc sections moved rather than removed, even when prior behaviour is preserved.
- **Tests:** when reporting a bug, check whether existing tests assert the wrong behaviour and say what they should expect instead. Request new tests only for behaviour not already covered.
- **Writing:** read changed docs, skills, help text and PR descriptions in full as a first-time reader, not only as diff hunks. Check them against [AGENTS.md](AGENTS.md#writing-for-the-reader).
- **No duplication:** flag docs or skills that restate what code, comments, `--help`, API docs or schemas already own. Cite the source and recommend cutting or linking instead.
