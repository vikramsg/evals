import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { checkMarkdown } from "../../../scripts/lint/markdown.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "evals-markdown-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Writes the tracked `files` and the `untracked` ones under the root, and checks the tracked Markdown files. */
async function check(files: Record<string, string>, untracked: Record<string, string> = {}) {
  for (const [path, content] of Object.entries({ ...files, ...untracked })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return checkMarkdown(root, Object.keys(files));
}

test("accepts links that resolve, URLs and fragments, and ignores links in code", async () => {
  expect(await check({
    "README.md": "See [docs](docs/guide.md#setup), [the guide](./docs/), [npm](https://www.npmjs.com) and [below](#below).\n\n```md\n[gone](missing.md)\n```\n\n`[gone](missing.md)`\n",
    "docs/guide.md": "Back to the [readme](../README.md).\n",
  })).toEqual([]);
});

test("reports a relative link to a missing or untracked file, on its line, or that leaves the repository", async () => {
  const outside = `../${"../".repeat(root.split("/").length)}etc/hosts`;
  expect(await check(
    { "docs/guide.md": `Intro.\nSee [the contract](contract.md)\nand [hosts](${outside}), [notes](notes.md).\n` },
    { "docs/notes.md": "Local notes.\n" },
  )).toEqual([
    { file: "docs/guide.md", line: 2, message: "contract.md does not resolve to a tracked file or directory" },
    { file: "docs/guide.md", line: 3, message: `${outside} leaves the repository` },
    { file: "docs/guide.md", line: 3, message: "notes.md does not resolve to a tracked file or directory" },
  ]);
});

test("reports a skill link that leaves the skill's directory", async () => {
  expect(await check({
    "skills/a/SKILL.md": "Use [the reference](references/x.md) and [notes](..notes.md), not [rules](../../docs/rules.md) or [b](../b/SKILL.md).\n",
    "skills/a/..notes.md": "Notes.\n",
    "skills/a/references/x.md": "Back to [the skill](../SKILL.md).\n",
    "skills/b/SKILL.md": "B.\n",
    "docs/rules.md": "Rules.\n",
  })).toEqual([
    { file: "skills/a/SKILL.md", line: 1, message: "../../docs/rules.md leaves the a skill's directory, which is all an installed skill has" },
    { file: "skills/a/SKILL.md", line: 1, message: "../b/SKILL.md leaves the a skill's directory, which is all an installed skill has" },
  ]);
});

test("reports a skill link to a README, relative, by URL, bare or through its directory", async () => {
  expect(await check({
    "skills/a/SKILL.md": "Read [the readme](README.md) and [upstream](https://github.com/o/r/blob/main/README.md#use).\nSee https://github.com/o/r/blob/main/README.md and [the docs](docs/).\n",
    "skills/a/README.md": "A.\n",
    "skills/a/docs/README.md": "Docs.\n",
  })).toEqual([
    { file: "skills/a/SKILL.md", line: 1, message: "README.md links to a README from a skill" },
    { file: "skills/a/SKILL.md", line: 1, message: "https://github.com/o/r/blob/main/README.md#use links to a README from a skill" },
    { file: "skills/a/SKILL.md", line: 2, message: "https://github.com/o/r/blob/main/README.md links to a README from a skill" },
    { file: "skills/a/SKILL.md", line: 2, message: "docs/ links to a directory with a README from a skill" },
  ]);
});
