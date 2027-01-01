import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { hostGit, repositoryRoot } from "../../src/benchmark/fixture.ts";

let directory: string;
beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "evals-repository-")));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

test("Git finds the fixture worktree root from a nested directory", async () => {
  const repository = join(directory, "repository");
  const nested = join(repository, "nested");
  await mkdir(nested, { recursive: true });
  await hostGit(repository, process.env)(["init", "--quiet"]);
  expect(await repositoryRoot(nested, process.env)).toBe(repository);
});

test("Git refuses a directory outside a worktree", async () => {
  await expect(repositoryRoot(directory, process.env)).rejects.toThrow(/rev-parse/);
});

test("Git fetches a commit missing from the clone from origin by ID, and rethrows a failure whose commits are present", async () => {
  const origin = join(directory, "origin");
  await mkdir(origin);
  const author = ["-c", "user.name=Evals", "-c", "user.email=evals@example.invalid"];
  const inOrigin = hostGit(origin, process.env);
  await inOrigin(["init", "--quiet", "--initial-branch=main"]);
  await inOrigin([...author, "commit", "--quiet", "--allow-empty", "--message=base"]);
  await inOrigin(["switch", "--quiet", "--create", "pull"]);
  await inOrigin([...author, "commit", "--quiet", "--allow-empty", "--message=pull"]);
  const present = (await inOrigin(["rev-parse", "main"])).toString().trim();
  const missing = (await inOrigin(["rev-parse", "pull"])).toString().trim();
  await inOrigin(["clone", "--quiet", "--single-branch", "--branch=main", origin, join(directory, "clone")], { cwd: directory });

  const git = hostGit(join(directory, "clone"), process.env);
  expect((await git(["cat-file", "-t", missing])).toString()).toBe("commit\n");
  await expect(git(["cat-file", "-t", `${present}:absent.txt`])).rejects.toThrow(/git cat-file failed/);
});
