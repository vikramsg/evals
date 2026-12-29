import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { main } from "../src/gh.ts";
import type { GhConfig } from "../src/gh.ts";

let workspace: string;
const config: GhConfig = { repository: "octo/widgets", pullRequest: ".git/evals/pull-request.md" };
beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "evals-gh-"));
});
afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

/** Runs `gh` in the workspace on branch `topic`, with `log` as the output of every `git log`, and collects its streams. */
async function gh(argv: ReadonlyArray<string>, options: { stdin?: string; log?: string } = {}) {
  let out = "";
  let err = "";
  const effects: NonNullable<Parameters<typeof main>[2]> = {
    argv,
    cwd: workspace,
    readStdin: async () => options.stdin ?? "",
    git: async (args) => (args[0] === "log" ? (options.log ?? "") : "topic\n"),
    out: (text) => (out += text),
    err: (text) => (err += text),
  };
  // `main` reports through the process's exit code, which the test process must not keep.
  const before = process.exitCode;
  try {
    await main(config, workspace, effects);
    return { code: process.exitCode, out, err };
  } finally {
    process.exitCode = before;
  }
}

const published = () => readFile(join(workspace, config.pullRequest), "utf8").catch(() => null);
const unpublish = () => rm(join(workspace, config.pullRequest));

describe("gh pr create", () => {
  test("publishes the pull request as front matter and the verbatim body, and prints its URL", async () => {
    const result = await gh([
      "pr", "create", "-t", "fix: keep: colons", "--body", "## Why\n\nBecause.\n", "-B", "release", "--head", "topic", "-d",
      "-l", "docs,ci", "-r", "alice", "-a", "bob", "-m", "v1", "-p", "Roadmap", "-T", "pull_request_template.md", "--no-maintainer-edit",
    ]);

    expect(result).toEqual({ code: 0, out: "https://github.com/octo/widgets/pull/1\n", err: "" });
    expect(await published()).toBe(
      '---\ntitle: "fix: keep: colons"\nbase: "release"\nhead: "topic"\ndraft: true\nrepository: "octo/widgets"\nmilestone: "v1"\nlabels: ["docs","ci"]\nreviewers: ["alice"]\nassignees: ["bob"]\nprojects: ["Roadmap"]\n---\n\n## Why\n\nBecause.\n',
    );
  });

  test("reads the body from stdin with `-F -` and from a file relative to the working directory", async () => {
    await gh(["pr", "create", "--title", "T", "-F", "-"], { stdin: "from stdin\n" });
    const first = await published();
    await unpublish();
    await writeFile(join(workspace, "notes.md"), "from a file\n");
    await gh(["pr", "create", "--title", "T", "--body-file", "notes.md"]);

    expect([first?.endsWith("\n\nfrom stdin\n"), (await published())?.endsWith("\n\nfrom a file\n")]).toEqual([true, true]);
  });

  test("the fill modes take the title and body from the branch's commits, and explicit flags override them", async () => {
    const twoCommits = "Add widgets\0Widgets render.\n\u001eFix spacing\0Even gaps.\n\u001e";
    const bodies: Array<string | null> = [];
    for (const argv of [["--fill"], ["-f", "-t", "Widgets"], ["--fill-first"], ["--fill-verbose"]]) {
      await gh(["pr", "create", ...argv], { log: twoCommits });
      bodies.push(await published());
      await unpublish();
    }
    await gh(["pr", "create", "--fill"], { log: "Add widgets\0Widgets render in the sidebar.\n\u001e" });

    expect(bodies[0]).toMatch(/^---\ntitle: "Topic"\n[\s\S]*\n---\n\n- Add widgets\n- Fix spacing$/);
    expect(bodies[1]).toContain('title: "Widgets"');
    expect(bodies[2]).toMatch(/title: "Add widgets"[\s\S]*\n---\n\nWidgets render\.$/);
    expect(bodies[3]).toMatch(/title: "Topic"[\s\S]*\n---\n\nAdd widgets\n\nWidgets render\.\n\nFix spacing\n\nEven gaps\.$/);
    expect(await published()).toMatch(/title: "Add widgets"[\s\S]*\n---\n\nWidgets render in the sidebar\.$/);
  });

  test("without a title and body or a fill flag, fails as gh does and publishes nothing", async () => {
    const result = await gh(["pr", "create", "--title", "Only a title"]);

    expect(result.code).toBe(1);
    expect(result.err).toMatch(/must provide `--title` and `--body`/);
    expect(await published()).toBeNull();
  });

  test("a second pull request fails, leaves the first unchanged and leaves no staged file", async () => {
    await gh(["pr", "create", "-t", "First", "-b", "one"]);
    const first = await published();
    const second = await gh(["pr", "create", "-t", "Second", "-b", "two"]);

    expect(second.code).toBe(1);
    expect(second.err).toMatch(/already exists/);
    expect(await published()).toBe(first);
    expect(await readdir(join(workspace, ".git", "evals"))).toEqual(["pull-request.md"]);
  });
});

describe("read-only probes", () => {
  test.each([
    [["--version"], /^gh version /],
    [["auth", "status", "-h", "github.com", "-a"], /Logged in to github\.com account octo/],
    [["repo", "view", "-b", "main", "--json", "defaultBranchRef", "-q", ".defaultBranchRef.name"], /^main\n$/],
    [["repo", "view", "--json", "nameWithOwner,url"], /"url": "https:\/\/github\.com\/octo\/widgets"/],
    [["pr", "list", "-A", "@me", "-s", "open", "-L", "5", "-S", "skills", "--json", "number"], /^\[\]\n$/],
    [["pr", "list", "--head", "topic", "--json", "number,url", "--jq", ".[].url"], /^$/],
    [["pr", "list", "--json", "number", "-q", "length"], /^0\n$/],
    [["pr", "status", "-R", "octo/widgets"], /no pull request associated with \[topic\]/],
    [["pr", "create", "--help"], /--body-file/],
  ])("gh %j answers like gh and publishes nothing", async (argv, output) => {
    const result = await gh(argv);

    expect(result.code).toBe(0);
    expect(result.out).toMatch(output);
    expect(await published()).toBeNull();
  });

  test("gh pr view before a pull request exists fails as gh does", async () => {
    expect(await gh(["pr", "view", "--json", "url"])).toEqual({ code: 1, out: "", err: 'no pull requests found for branch "topic"\n' });
  });
});

test("an unavailable command or flag fails with exit code 1 and leaves the workspace untouched", async () => {
  const results = [
    await gh(["api", "repos/octo/widgets"]),
    await gh(["pr", "create", "--web"]),
    await gh(["pr", "list", "--json", "number", "--jq", "map(.number)"]),
    await gh(["pr", "status", "--json", "currentBranch"]),
    await gh(["pr", "list", "--jq", "length"]),
  ];

  expect(results.map((result) => [result.code, result.out])).toEqual(Array.from({ length: 5 }, () => [1, ""]));
  expect(results[0]?.err).toBe("gh: `gh api repos/octo/widgets` is not available offline\n");
  expect(await readdir(workspace)).toEqual([]);
});
