# Review focus

- Does the code follow AGENTS.md
- **Simplification:** judge overhauls against what users need. Flag unnecessary code or doc sections moved rather than removed, even when prior behaviour is preserved.
- **Tests:** when reporting a bug, check whether existing tests assert the wrong behaviour and say what they should expect instead. Request new tests only for behaviour not already covered.
- **Writing:** read changed docs, skills, help text and PR descriptions in full as a first-time reader, not only as diff hunks. 
- **No duplication:** flag docs or skills that restate what code, comments, `--help`, API docs or schemas already own. Cite the source and recommend cutting or linking instead.
