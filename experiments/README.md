# Experiments

Each experiment evaluates a change to context files in this repository and keeps its recorded runs.

| Experiment | Problem | Outcome |
| --- | --- | --- |
| [reader-focused-writing](reader-focused-writing/README.md) | Agents dump implementation details and build notes into docs and PR descriptions instead of writing only what the intended reader needs. | Not accepted (0/10 holdout for baseline and `manual`); the `manual` rules were adopted into `AGENTS.md` for their precision gains. [Deciding run](reader-focused-writing/runs/2026-12-28T193149Z/REPORT.md) |
| [scannable-writing](scannable-writing/README.md) | Agents write dense walls of prose in docs and PR descriptions instead of scannable lists, tables, headings or diagrams. | `manual` passes the pooled holdout rule (3/6 against baseline 0/6; GEPA `p4` 1/6) but misses the 0.8 per-task target (`contract-suite-resume` 1/3, `pr-parallel-pool` 2/3). `AGENTS.md` adopts its first three bullets; that subset is unmeasured. [Deciding run](scannable-writing/runs/2027-01-01T124131Z-2693/REPORT.md) |
