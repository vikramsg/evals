import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: cloudflare.ignorePatterns,
  overrides: [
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
        "no-restricted-imports": [
          "error",
          {
            paths: [
              { name: "node:child_process", message: "Experiments run through the evals CLI, not their own processes." },
              { name: "child_process", message: "Experiments run through the evals CLI, not their own processes." },
              { name: "node:util", message: "Experiments do not parse arguments; the evals CLI does." },
              { name: "util", message: "Experiments do not parse arguments; the evals CLI does." },
            ],
            patterns: [
              {
                group: ["./**", "../**", "!../../src/index.ts"],
                message: "Import from `@vikramsg/evals` or `../../src/index.ts` only.",
              },
            ],
          },
        ],
      },
    },
  ],
});
