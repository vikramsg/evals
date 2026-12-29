import type { IConfiguration } from "dependency-cruiser";

const schemas = String.raw`^src/(models\.ts|.+/schema\.ts)$`;
const harnessInternals = String.raw`^src/(agy|opencode)/|^src/(sandbox|host-paths)\.ts$`;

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
      from: { path: "^src/agy/" },
      to: { path: "^src/opencode/" },
    },
    {
      name: "opencode-not-agy",
      comment: "The OpenCode harness and the agy harness do not depend on each other.",
      severity: "error",
      from: { path: "^src/opencode/" },
      to: { path: "^src/agy/" },
    },
    {
      name: "harness-internals-through-harness",
      comment: "Only src/harness.ts reaches a harness's modules or the sandbox and its host paths; every other module goes through it.",
      severity: "error",
      from: { path: "^src/", pathNot: [harnessInternals, String.raw`^src/harness\.ts$`] },
      to: { path: harnessInternals },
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
