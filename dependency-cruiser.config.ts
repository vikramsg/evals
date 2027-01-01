import type { IConfiguration } from "dependency-cruiser";

const schemas = String.raw`^src/(models\.ts|.+/schema\.ts)$`;
const entrypoints = String.raw`^src/(cli\.ts|api/)`;
const harnessInternals = String.raw`^src/harness/(?!index\.ts$)`;

/** How modules under `src/` may depend on each other. `pnpm lint` checks it. */
const config: IConfiguration = {
  forbidden: [
    {
      name: "schemas-import-only-schemas",
      comment: "Schema modules hold Zod schemas and their types only: they import zod and other schema modules, never I/O, CLI or SDK packages.",
      severity: "error",
      from: { path: schemas },
      to: { pathNot: ["(^|/)node_modules/zod/", schemas] },
    },
    {
      name: "agy-not-opencode",
      comment: "The agy harness and the OpenCode harness do not depend on each other.",
      severity: "error",
      from: { path: "^src/harness/agy/" },
      to: { path: "^src/harness/opencode/" },
    },
    {
      name: "opencode-not-agy",
      comment: "The OpenCode harness and the agy harness do not depend on each other.",
      severity: "error",
      from: { path: "^src/harness/opencode/" },
      to: { path: "^src/harness/agy/" },
    },
    {
      name: "harness-internals-through-harness",
      comment: "Modules outside src/harness/ reach the harnesses, the sandbox and their helpers only through src/harness/index.ts.",
      severity: "error",
      from: { path: "^src/", pathNot: "^src/harness/" },
      to: { path: harnessInternals },
    },
    {
      name: "domains-not-runs",
      comment: "The benchmark, judge, harness and optimizer modules do not depend on how runs are orchestrated.",
      severity: "error",
      from: { path: "^src/(benchmark|judge|harness|optimize)/" },
      to: { path: "^src/runs/" },
    },
    {
      name: "entrypoints-not-imported",
      comment: "Only src/cli.ts and src/api/ depend on the CLI and API entrypoints; no domain module reaches back into them.",
      severity: "error",
      from: { path: "^src/", pathNot: entrypoints },
      to: { path: entrypoints },
    },
    {
      name: "cli-through-api-index",
      comment: "src/cli.ts reaches the API only through src/api/index.ts.",
      severity: "error",
      from: { path: String.raw`^src/cli\.ts$` },
      to: { path: String.raw`^src/api/(?!index\.ts$)` },
    },
    {
      name: "no-circular",
      comment: "No module depends on itself through others, type-only imports included.",
      severity: "error",
      from: { path: "^src/" },
      to: { circular: true },
    },
  ],
  options: {
    tsConfig: { fileName: "tsconfig.json" },
    // Type-only imports are dependencies too.
    tsPreCompilationDeps: true,
    doNotFollow: { path: "node_modules" },
  },
};

export default config;
