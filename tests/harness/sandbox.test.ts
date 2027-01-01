import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { openSandbox, sessionRuntime } from "../../src/harness/sandbox.ts";

/** The packages the session runner loads inside the sandbox. */
const runnerPackages = ["@anthropic-ai/sandbox-runtime", "@opencode/sdk", "commander", "undici", "zod"];

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "evals-runtime-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Writes a package manifest for `name` in `directory`, its install directory. */
async function installPackage(directory: string, name: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "package.json"), JSON.stringify({ name }));
}

/** Writes an entrypoint at `source/cli.js` and returns the runtime the sandbox would allow for it. */
async function runtimeFrom(source: string) {
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "cli.js"), "");
  return sessionRuntime(join(source, "cli.js"), "/repo", "/runs");
}

test("a platform other than macOS and Linux is refused with the supported ones named", async () => {
  await expect(openSandbox([], "win32")).rejects.toThrow(/macOS.*Linux.*win32/);
});

test("the runtime allows the hoisted install directory where Node finds its packages", async () => {
  const modules = join(root, "node_modules");
  for (const name of runnerPackages) {
    await installPackage(join(modules, name), name);
  }
  expect((await runtimeFrom(join(root, "packages", "evals", "dist"))).dependencies).toEqual([modules]);
});

test("the runtime allows both pnpm's dependency links and the virtual store with their targets", async () => {
  const store = join(root, "node_modules", ".pnpm");
  const lookup = join(store, "evals@0.1.0", "node_modules");
  for (const name of runnerPackages) {
    const target = join(store, `${name.replace("/", "+")}@1.0.0`, "node_modules", name);
    await installPackage(target, name);
    const link = join(lookup, name);
    await mkdir(join(link, ".."), { recursive: true });
    await symlink(relative(join(link, ".."), target), link);
  }
  expect((await runtimeFrom(join(lookup, "evals", "dist"))).dependencies).toEqual([lookup, store]);
});
