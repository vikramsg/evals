import type { KnipConfig } from "knip";

/** What `pnpm lint` checks for unused files, dependencies and exports. */
const config: KnipConfig = {
  entry: [
    // The package export and bin. Knip does not map `dist/` back to `src/`, and production mode needs the bin listed.
    "src/index.ts!",
    "src/cli.ts!",
    // The gh stand-in, which its launcher imports by path to call `main`.
    "src/benchmark/gh.ts!",
    // Definitions `evals run` loads.
    "experiments/*/experiment.ts",
    // The isolation probe tests/real/session.test.ts runs by path inside the sandbox.
    "tests/real/probe.ts",
  ],
  project: ["src/**/*.ts!", "tests/**/*.ts", "experiments/**/*.ts", "scripts/**/*.ts"],
  // External programs: agy is on the user's PATH; evals is this package's own bin in CI's pack smoke test.
  ignoreBinaries: ["agy", "evals"],
};

export default config;
