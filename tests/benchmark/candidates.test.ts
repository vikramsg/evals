import { describe, expect, test } from "vitest";
import { loadCandidate } from "../../src/benchmark/candidates.ts";
import { applyEdits } from "../../src/benchmark/fixture.ts";
import type { Tree } from "../../src/benchmark/fixture.ts";

/** Reads `text` as the content of every file. */
const reading = (text: string) => async () => text;
const tree = (files: Record<string, string>): Tree => new Map(Object.entries(files).map(([path, content]) => [path, { content: Buffer.from(content), executable: false }]));

const gitPatch = `diff --git a/AGENTS.md b/AGENTS.md
--- a/AGENTS.md
+++ b/AGENTS.md
@@ -1,2 +1,2 @@
 # Rules
-Be brief.
+Write for the reader.
diff --git a/bin/check b/bin/check
new file mode 100755
--- /dev/null
+++ b/bin/check
@@ -0,0 +1 @@
+echo ok
diff --git a/OLD.md b/OLD.md
deleted file mode 100644
--- a/OLD.md
+++ /dev/null
@@ -1 +0,0 @@
-old
`;

describe("loadCandidate", () => {
  test("reads a .json context change", async () => {
    const change = { description: "Rules", edits: [{ kind: "add", path: "RULES.md", content: "Be clear." }] };
    expect(await loadCandidate("manual", "/c/manual.json", reading(JSON.stringify(change)))).toEqual(change);
  });

  test("reads a unified diff as a patch of each changed file, an add with its mode and a delete, which apply to the fixture", async () => {
    const change = await loadCandidate("manual", "/c/manual.patch", reading(gitPatch));
    expect(change.description).toBe("manual from manual.patch");
    expect(change.edits.map(({ kind, path }) => [kind, path])).toEqual([["patch", "AGENTS.md"], ["add", "bin/check"], ["delete", "OLD.md"]]);
    const applied = applyEdits(tree({ "AGENTS.md": "# Rules\nBe brief.\n", "OLD.md": "old\n" }), change.edits);
    expect(Object.fromEntries([...applied].map(([path, { content, executable }]) => [path, [content.toString(), executable]]))).toEqual({
      "AGENTS.md": ["# Rules\nWrite for the reader.\n", false],
      "bin/check": ["echo ok\n", true],
    });
  });

  test.each([
    { name: "a rename", source: "/c/x.diff", text: "--- a/OLD.md\n+++ b/NEW.md\n@@ -1 +1 @@\n-a\n+b\n", message: /renamed or copied files are not supported/ },
    { name: "a path outside the fixture", source: "/c/x.patch", text: "--- a/../x\n+++ b/../x\n@@ -1 +1 @@\n-a\n+b\n", message: /not a relative path inside the fixture/ },
    { name: "a patch without hunks", source: "/c/x.patch", text: "", message: /needs a text hunk/ },
    { name: "an invalid context change", source: "/c/x.json", text: JSON.stringify({ description: "none", edits: [] }), message: /x\.json is not a valid context change/ },
    { name: "another kind of file", source: "/c/x.txt", text: "", message: /must be a \.json context change or a \.patch or \.diff unified diff/ },
  ])("refuses $name", async ({ source, text, message }) => {
    await expect(loadCandidate("manual", source, reading(text))).rejects.toThrow(message);
  });
});
