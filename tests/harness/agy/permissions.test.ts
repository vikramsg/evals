import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { decidePermission } from "../../../src/harness/agy/permissions.ts";
import type { PermissionScope, ToolRequest } from "../../../src/harness/agy/permissions.ts";
import { callAfter, emptyTranscript, toolCallPatch } from "../../../src/harness/agy/transcript.ts";
import type { PermissionRule } from "../../../src/models.ts";

let root: string;
let scope: PermissionScope;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "evals-agy-permissions-")));
  scope = { workspace: join(root, "workspace"), readOnly: [join(root, "upstream")], denied: [join(root, "home", ".gemini")] };
  for (const directory of [scope.workspace, join(root, "upstream"), join(root, "home", ".gemini")]) {
    await mkdir(directory, { recursive: true });
  }
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** The request agy's tool call of `kind` makes, parsed as it is where it arrives. */
const request = (kind: string, paths: Array<string> = [], rest: { title?: string; rawInput?: unknown } = {}): ToolRequest =>
  callAfter(emptyTranscript, toolCallPatch({ toolCallId: "call", kind, locations: paths.map((path) => ({ path })), ...rest }));
const allowed = async (tool: ToolRequest, rules: Array<PermissionRule> = []) => (await decidePermission(tool, scope, rules)).allow;

describe("decidePermission", () => {
  test("allows reads and edits inside the workspace, relative or absolute, including files that do not exist yet", async () => {
    expect(await allowed(request("read", ["notes.md"]))).toBe(true);
    expect(await allowed(request("edit", [join(scope.workspace, "new", "file.md")]))).toBe(true);
  });

  test("denies paths outside the workspace, reached by `..`, by a symlink or by a raw input field", async () => {
    await symlink(join(root, "home"), join(scope.workspace, "escape"));
    for (const tool of [
      request("read", ["../home/notes"]),
      request("read", ["/etc/hosts"]),
      request("edit", ["escape/notes"]),
      request("read", [], { rawInput: { file_path: "/etc/passwd" } }),
      request("execute", [], { rawInput: { command: "ls", cwd: "/" } }),
    ]) {
      expect(await allowed(tool), JSON.stringify(tool)).toBe(false);
    }
  });

  test("denies agy's data directory even to reads, and lets upstream be read but not written", async () => {
    expect(await allowed(request("read", [join(root, "home", ".gemini", "antigravity-cli", "token")]))).toBe(false);
    expect(await allowed(request("read", [join(root, "upstream", "repo", "HEAD")]))).toBe(true);
    expect(await allowed(request("edit", [join(root, "upstream", "repo", "HEAD")]))).toBe(false);
  });

  test("denies fetches, MCP tools and commands that ask to leave agy's sandbox", async () => {
    for (const tool of [
      request("fetch", [], { rawInput: { url: "https://example.com" } }),
      request("other", [], { title: "mcp__github__list_issues" }),
      request("mcp", [], { title: "list_issues" }),
      request("execute", [], { title: "ls", rawInput: { command: "ls", bypassSandbox: true } }),
      request("execute", [], { rawInput: { command: "make", bypass_sandbox: true } }),
    ]) {
      expect(await allowed(tool), JSON.stringify(tool)).toBe(false);
    }
  });

  test("allows commands and edits that only mention URLs or MCP", async () => {
    for (const tool of [
      request("execute", [], { rawInput: { command: 'gh pr create --body "See https://github.com/vikramsg/evals"' } }),
      request("execute", [], { title: "rg mcp src/", rawInput: { command: ["rg", "mcp", "src/"] } }),
      request("edit", ["README.md"], { title: "Link https://example.com", rawInput: { file_path: "README.md", new_string: "[docs](https://example.com)" } }),
      request("execute", [], { rawInput: { command: "ls", bypassSandbox: false } }),
    ]) {
      expect(await allowed(tool), JSON.stringify(tool)).toBe(true);
    }
  });

  test("applies the harness's rules to commands and workspace paths, the last matching rule winning, and allows what no rule matches", async () => {
    const rules: Array<PermissionRule> = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "bash", resource: "git push*", effect: "deny" },
      { action: "edit", resource: "docs/*", effect: "deny" },
    ];
    expect(await allowed(request("execute", [], { rawInput: { command: "git push origin" } }), rules)).toBe(false);
    expect(await allowed(request("execute", [], { rawInput: { command: "git status" } }), rules)).toBe(true);
    expect(await allowed(request("edit", [join(scope.workspace, "docs", "a.md")]), rules)).toBe(false);
    expect(await allowed(request("read", ["docs/a.md"]), rules)).toBe(true);
    expect(await allowed(request("edit", ["docs/a.md"]))).toBe(true);
    // Reversed, the blanket allow comes last and wins, as in OpenCode.
    expect(await allowed(request("execute", [], { rawInput: { command: "git push origin" } }), rules.toReversed())).toBe(true);
    expect(await allowed(request("edit", ["docs/a.md"]), rules.toReversed())).toBe(true);
  });

  test("denies a call when the last rule matching any one of its paths denies, and a trailing ` *` also matches the bare command", async () => {
    const rules: Array<PermissionRule> = [{ action: "edit", resource: "secret.md", effect: "deny" }];
    expect(await allowed(request("edit", ["notes.md", "secret.md"]), rules)).toBe(false);
    expect(await allowed(request("execute", [], { rawInput: { command: "git push" } }), [{ action: "bash", resource: "git push *", effect: "deny" }])).toBe(false);
  });
});
