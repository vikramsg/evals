import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SkillDocument, SkillInstallResult, SkillSummary } from "./models.ts";

function outside(directory: string, path: string): boolean {
  const location = relative(directory, path);
  return location === ".." || location.startsWith(`..${sep}`) || isAbsolute(location);
}

async function canonicalDirectory(directory: string): Promise<string> {
  try {
    return await realpath(directory);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
    return join(await canonicalDirectory(dirname(directory)), basename(directory));
  }
}

async function copySkill(source: string, directory: string, name: string, force: boolean): Promise<string> {
  const parent = await canonicalDirectory(directory);
  const destination = join(parent, name);
  if (!outside(source, destination) || !outside(destination, source)) {
    throw new Error("the installation overlaps the bundled skill");
  }
  await mkdir(parent, { recursive: true });
  if (!force) {
    try {
      await mkdir(destination);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") {
        throw new Error(`${destination} already exists; use --force to replace it`, { cause: error });
      }
      throw error;
    }
    try {
      await cp(source, destination, { recursive: true, verbatimSymlinks: true });
    } catch (error) {
      await rm(destination, { recursive: true, force: true });
      throw error;
    }
    return destination;
  }

  const staged = await mkdtemp(join(parent, ".skill-install-"));
  try {
    const replacement = join(staged, name);
    await cp(source, replacement, { recursive: true, verbatimSymlinks: true });
    await rm(destination, { recursive: true, force: true });
    await rename(replacement, destination);
    return destination;
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}

/** The bundled skills in `root`, by name. */
export async function listSkills(root: string): Promise<Array<SkillSummary>> {
  const entries = await readdir(root, { withFileTypes: true });
  const names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).toSorted();
  return Promise.all(names.map(async (name) => ({ name, path: await realpath(join(root, name)) })));
}

async function skillDirectory(root: string, name: string): Promise<string> {
  const skill = (await listSkills(root)).find((entry) => entry.name === name);
  if (skill === undefined) {
    throw new Error(`unknown bundled skill: ${name}`);
  }
  return skill.path;
}

/** The file `file` of the bundled skill `name` in `root`, as stored. Throws when it resolves outside the skill. */
export async function readSkill(root: string, name: string, file: string): Promise<SkillDocument> {
  const directory = await skillDirectory(root, name);
  const resolved = await realpath(resolve(directory, file));
  if (outside(directory, resolved)) {
    throw new Error(`file is outside the bundled skill: ${file}`);
  }
  return { name, path: directory, file, content: await readFile(resolved, "utf8") };
}

/** Copies the bundled skill `name` in `root` and its references into the skills directory `directory`, replacing an existing copy only when `force` is set. */
export async function installSkill(root: string, name: string, { directory, force }: { directory: string; force: boolean }): Promise<SkillInstallResult> {
  return { name, destination: await copySkill(await skillDirectory(root, name), directory, name, force) };
}
