import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";
import type { DummyRuleMap } from "oxlint";

/** Raw JSON text is decoded only in src/json.ts, which parses the value with a schema right away. */
const jsonParse = { object: "JSON", property: "parse", message: "Parse JSON text with `parseJson` or `safeParseJson` from src/json.ts." };
/** The environment is read at the process boundary and passed inward. */
const processEnv = { object: "process", property: "env", message: "Read the environment in src/cli.ts, src/config.ts or src/harness/credentials.ts and pass it in." };
/** Programs start from an argument array; `exec` and `execSync` run a shell command line. */
const noShell = { importNames: ["exec", "execSync"], message: "Start programs with `execFile` or `spawn` and an argument array, never through a shell." };
/** Package code and test helpers stay in small, shallow functions. */
const smallFunctions = {
  complexity: ["error", 10],
  "max-lines-per-function": ["error", { max: 50, skipBlankLines: true, skipComments: true }],
  "max-depth": ["error", 3],
  "max-nested-callbacks": ["error", 3],
} satisfies DummyRuleMap;
/** Tests pass fakes in as arguments rather than patching modules, globals or the environment. */
const noPatching = ["mock", "doMock", "stubEnv", "stubGlobal", "spyOn"].map((property) => ({
  object: "vi",
  property,
  message: "Pass a fake in as an argument instead.",
}));

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: cloudflare.ignorePatterns,
  jsPlugins: ["./scripts/lint/experiments.ts", "./scripts/lint/schemas.ts"],
  rules: {
    "no-restricted-imports": ["error", { paths: [{ name: "node:child_process", ...noShell }, { name: "child_process", ...noShell }] }],
  },
  overrides: [
    {
      files: ["src/**"],
      rules: {
        ...smallFunctions,
        "max-params": ["error", 4],
        // Values are parsed or narrowed, never asserted; `as const` stays allowed.
        "typescript/consistent-type-assertions": ["error", { assertionStyle: "never" }],
        // Oxlint skips type-only imports unless told otherwise; a cycle of types is still a cycle.
        "import/no-cycle": ["error", { ignoreTypes: false }],
        "no-restricted-properties": ["error", jsonParse, processEnv],
      },
    },
    {
      // The process boundary: these modules read the environment.
      files: ["src/cli.ts", "src/config.ts", "src/harness/credentials.ts"],
      rules: { "no-restricted-properties": ["error", jsonParse] },
    },
    {
      files: ["src/json.ts"],
      rules: { "no-restricted-properties": ["error", processEnv] },
    },
    {
      files: ["src/models.ts", "src/**/schema.ts"],
      rules: { "schemas/pure": "error" },
    },
    {
      // Test helpers, such as fakes, are held to package code's limits; test files are exempt.
      files: ["tests/**"],
      excludeFiles: ["**/*.test.ts"],
      rules: smallFunctions,
    },
    {
      files: ["tests/**"],
      rules: { "no-restricted-properties": ["error", ...noPatching] },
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
