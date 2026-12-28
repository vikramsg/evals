import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { expect, test } from "vitest";

const experiments = join(import.meta.dirname, "../experiments");
// An experiment is one `experiment.ts` plus the runs the CLI recorded for it; setup, recording and calibration stay in the CLI.
const definition = /^[^/]+\/experiment\.ts$/;
const recorded = /^[^/]+\/runs\/.+$/;
const script = /\.[cm]?[jt]sx?$/;

test("each experiment holds only experiment.ts and recorded runs", async () => {
  const entries = existsSync(experiments) ? await readdir(experiments, { recursive: true, withFileTypes: true }) : [];
  const files = entries.filter((entry) => entry.isFile()).map((entry) => relative(experiments, join(entry.parentPath, entry.name)));
  const stray = files.filter((path) => !definition.test(path) && !(recorded.test(path) && !script.test(path)));
  const missing = entries
    .filter((entry) => entry.isDirectory() && entry.parentPath === experiments && !files.includes(`${entry.name}/experiment.ts`))
    .map((entry) => entry.name);
  expect({ stray, missing }).toEqual({ stray: [], missing: [] });
});
