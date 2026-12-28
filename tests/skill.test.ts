import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { skill } from "../src/skill.ts";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "evals-skill-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

test("lists the shipped skill", async () => {
  expect(await skill({ kind: "list" })).toBe("agent-eval\n");
});

async function fixtureSkill(): Promise<string> {
  const root = join(directory, "root");
  await mkdir(join(root, "example", "references"), { recursive: true });
  await writeFile(join(root, "example", "SKILL.md"), "entry");
  await writeFile(join(root, "example", "references", "nested.md"), "nested");
  return root;
}

test("prints the bundled skill without modifying its contents, and every reference it links exists", async () => {
  const path = (await skill({ kind: "path", name: "agent-eval" })).trimEnd();
  expect(isAbsolute(path)).toBe(true);
  const entry = await skill({ kind: "show", name: "agent-eval", file: "SKILL.md" });
  expect(entry).toBe(await readFile(join(path, "SKILL.md"), "utf8"));
  for (const [, link] of entry.matchAll(/\]\((references\/[^)#]+)/g)) {
    expect(await readFile(join(path, link ?? ""), "utf8")).not.toBe("");
  }
});

test("prints a nested file and locates a directory that copies recursively", async () => {
  const root = await fixtureSkill();
  expect(await skill({ kind: "show", name: "example", file: "references/nested.md" }, root)).toBe("nested");
  const copy = join(directory, "copy");
  await cp((await skill({ kind: "path", name: "example" }, root)).trimEnd(), copy, { recursive: true });
  expect(await readFile(join(copy, "references", "nested.md"), "utf8")).toBe("nested");
});

test("rejects an unknown skill name or an absent file", async () => {
  await expect(skill({ kind: "path", name: "unknown" })).rejects.toThrow(/unknown bundled skill/);
  await expect(skill({ kind: "show", name: "agent-eval", file: "missing.md" })).rejects.toMatchObject({ code: "ENOENT" });
});

test("rejects file paths and links that resolve outside the skill", async () => {
  await mkdir(join(directory, "skill"));
  const outside = join(directory, "outside.md");
  await writeFile(outside, "outside");
  await symlink(outside, join(directory, "skill", "link.md"));
  for (const file of ["../outside.md", outside, "link.md"]) {
    await expect(skill({ kind: "show", name: "skill", file }, directory)).rejects.toThrow(/outside the bundled skill/);
  }
});

test("installs the bundled skill into a missing target directory", async () => {
  const target = join(directory, "skills");
  const installed = (await skill({ kind: "install", name: "agent-eval", directory: target, force: false })).trimEnd();
  expect(installed).toBe(join(await realpath(target), "agent-eval"));
  expect(await readFile(join(installed, "SKILL.md"), "utf8")).toBe(await skill({ kind: "show", name: "agent-eval", file: "SKILL.md" }));
});

test("installs nested files recursively", async () => {
  const root = await fixtureSkill();
  const installed = (await skill({ kind: "install", name: "example", directory: join(directory, "skills"), force: false }, root)).trimEnd();
  expect(await readFile(join(installed, "references", "nested.md"), "utf8")).toBe("nested");
});

test("refuses an existing install unless forced, then replaces its contents", async () => {
  const destination = join(directory, "agent-eval");
  await mkdir(destination);
  const stale = join(destination, "stale");
  await writeFile(stale, "old");
  const request = { kind: "install", name: "agent-eval", directory, force: false } as const;
  await expect(skill(request)).rejects.toThrow(/use --force/);
  expect(await readFile(stale, "utf8")).toBe("old");
  await skill({ ...request, force: true });
  await expect(readFile(stale)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(destination, "SKILL.md"), "utf8")).toBe(await skill({ kind: "show", name: "agent-eval", file: "SKILL.md" }));
});

test("forced installation replaces a symlink without touching its target", async () => {
  const outside = join(directory, "outside");
  const destination = join(directory, "agent-eval");
  await mkdir(outside);
  await symlink(outside, destination);
  await skill({ kind: "install", name: "agent-eval", directory, force: true });
  expect(await realpath(destination)).not.toBe(await realpath(outside));
  await expect(readFile(join(outside, "SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("refuses to replace or write into the bundled source", async () => {
  const name = "example";
  const source = join(directory, name);
  await mkdir(source);
  for (const target of [directory, join(source, "new")]) {
    await expect(skill({ kind: "install", name, directory: target, force: true }, directory)).rejects.toThrow(/overlaps/);
  }
  await expect(realpath(join(source, "new"))).rejects.toMatchObject({ code: "ENOENT" });
});
