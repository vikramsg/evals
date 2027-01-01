# Scannable writing

Agents write dense walls of prose in docs and PR descriptions instead of scannable lists, tables, headings or diagrams. Benchmark: [experiment.ts](experiment.ts); hand-written candidate: [manual.json](manual.json).

## Runs

| Run | Kind | Result |
| --- | --- | --- |
| [2027-01-01T124131Z-2693](runs/2027-01-01T124131Z-2693/REPORT.md) | `manual` and GEPA `p4` comparison | `manual` passes the pooled holdout rule (3/6 against baseline 0/6; GEPA `p4` 1/6) but misses the 0.8 per-task target (`contract-suite-resume` 1/3, `pr-parallel-pool` 2/3). `AGENTS.md` adopts its first three bullets; that subset is unmeasured. |
