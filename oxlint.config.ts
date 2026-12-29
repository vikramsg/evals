import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: cloudflare.ignorePatterns,
  jsPlugins: ["./scripts/lint/experiments.ts"],
  overrides: [
    {
      // Package code stays in small, shallow functions; tests and experiments are exempt.
      files: ["src/**"],
      rules: {
        complexity: ["error", 12],
        "max-lines-per-function": ["error", { max: 50, skipBlankLines: true, skipComments: true }],
        "max-depth": ["error", 3],
        "max-nested-callbacks": ["error", 3],
      },
    },
    {
      files: ["**/*.test.ts"],
      rules: {
        "vitest/expect-expect": "error",
        "vitest/hoisted-apis-on-top": "error",
        "vitest/no-conditional-expect": "error",
        "vitest/no-disabled-tests": "error",
        "vitest/no-identical-title": "error",
        "vitest/no-standalone-expect": "error",
        "vitest/valid-describe-callback": "error",
        // Vitest's `expect` takes a failure message as its second argument.
        "vitest/valid-expect": ["error", { maxArgs: 2 }],
        "vitest/valid-expect-in-promise": "error",
        "vitest/valid-title": "error",
      },
    },
    {
      // An experiment defines itself through the public API, so it cannot reach package internals or rebuild the CLI.
      files: ["experiments/**"],
      rules: {
        "experiments/only-experiment-file": "error",
        "no-restricted-imports": [
          "error",
          {
            paths: [
              { name: "node:child_process", message: "Experiments run through the evals CLI, not their own processes." },
              { name: "child_process", message: "Experiments run through the evals CLI, not their own processes." },
              { name: "node:util", importNames: ["parseArgs"], message: "Experiments do not parse arguments; the evals CLI does." },
              { name: "util", importNames: ["parseArgs"], message: "Experiments do not parse arguments; the evals CLI does." },
            ],
            patterns: [
              {
                group: ["./**", "../**", "!../../src/index.ts"],
                message: "Import from `../../src/index.ts` only.",
              },
            ],
          },
        ],
      },
    },
  ],
});
