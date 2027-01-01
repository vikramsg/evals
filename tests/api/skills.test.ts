import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { SkillDocument, SkillInstallResult } from "../../src/models.ts";
import { bundledSkills, send, withBody } from "./context.ts";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "evals-skill-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

/** The file `file` of skill `name` in `skillsRoot`, the bundled skills unless given. */
async function show(name: string, file?: string, skillsRoot = bundledSkills) {
  const query = file === undefined ? "" : `?${new URLSearchParams({ file })}`;
  return SkillDocument.parse(await send(directory, { method: "GET", path: `/api/skills/${name}${query}` }, { skillsRoot }));
}

/** Installs skill `name` from `skillsRoot` into `body.directory`, relative to the test directory. */
async function install(name: string, body: { directory: string; force?: boolean }, skillsRoot = bundledSkills) {
  return SkillInstallResult.parse(await send(directory, withBody({ method: "POST", path: `/api/skills/${name}/install` }, body), { skillsRoot }));
}

async function fixtureSkill(): Promise<string> {
  const root = join(directory, "root");
  await mkdir(join(root, "example", "references"), { recursive: true });
  await writeFile(join(root, "example", "SKILL.md"), "entry");
  await writeFile(join(root, "example", "references", "nested.md"), "nested");
  return root;
}

test("lists the shipped skill with its directory", async () => {
  expect(await send(directory, { method: "GET", path: "/api/skills" })).toEqual([{ name: "agent-eval", path: await realpath(join(bundledSkills, "agent-eval")) }]);
});

test("returns SKILL.md unless a file is named, without modifying its contents", async () => {
  const document = await show("agent-eval");
  expect(document).toEqual({ name: "agent-eval", path: await realpath(join(bundledSkills, "agent-eval")), file: "SKILL.md", content: await readFile(join(bundledSkills, "agent-eval", "SKILL.md"), "utf8") });
});

test("returns a nested file and locates a directory that copies recursively", async () => {
  const root = await fixtureSkill();
  const document = await show("example", "references/nested.md", root);
  expect(document.content).toBe("nested");
  const copy = join(directory, "copy");
  await cp(document.path, copy, { recursive: true });
  expect(await readFile(join(copy, "references", "nested.md"), "utf8")).toBe("nested");
});

test("rejects an unknown skill name or an absent file", async () => {
  await expect(show("unknown")).rejects.toThrow(/unknown bundled skill/);
  await expect(show("agent-eval", "missing.md")).rejects.toMatchObject({ code: "ENOENT" });
});

test("rejects file paths and links that resolve outside the skill", async () => {
  await mkdir(join(directory, "skill"));
  const outside = join(directory, "outside.md");
  await writeFile(outside, "outside");
  await symlink(outside, join(directory, "skill", "link.md"));
  for (const file of ["../outside.md", outside, "link.md"]) {
    await expect(show("skill", file, directory)).rejects.toThrow(/outside the bundled skill/);
  }
});

test("installs the bundled skill into a missing target directory, relative to the caller", async () => {
  const installed = await install("agent-eval", { directory: "skills" });
  expect(installed).toEqual({ name: "agent-eval", destination: join(await realpath(directory), "skills", "agent-eval") });
  expect(await readFile(join(installed.destination, "SKILL.md"), "utf8")).toBe((await show("agent-eval")).content);
});

test("installs nested files recursively", async () => {
  const root = await fixtureSkill();
  const installed = await install("example", { directory: join(directory, "skills") }, root);
  expect(await readFile(join(installed.destination, "references", "nested.md"), "utf8")).toBe("nested");
});

test("refuses an existing install unless forced, then replaces its contents", async () => {
  const destination = join(directory, "agent-eval");
  await mkdir(destination);
  const stale = join(destination, "stale");
  await writeFile(stale, "old");
  await expect(install("agent-eval", { directory })).rejects.toThrow(/use --force/);
  expect(await readFile(stale, "utf8")).toBe("old");
  await install("agent-eval", { directory, force: true });
  await expect(readFile(stale)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(destination, "SKILL.md"), "utf8")).toBe((await show("agent-eval")).content);
});

test("forced installation replaces a symlink without touching its target", async () => {
  const outside = join(directory, "outside");
  const destination = join(directory, "agent-eval");
  await mkdir(outside);
  await symlink(outside, destination);
  await install("agent-eval", { directory, force: true });
  expect(await realpath(destination)).not.toBe(await realpath(outside));
  await expect(readFile(join(outside, "SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("refuses to replace or write into the bundled source", async () => {
  const name = "example";
  const source = join(directory, name);
  await mkdir(source);
  for (const target of [directory, join(source, "new")]) {
    await expect(install(name, { directory: target, force: true }, directory)).rejects.toThrow(/overlaps/);
  }
  await expect(realpath(join(source, "new"))).rejects.toMatchObject({ code: "ENOENT" });
});
