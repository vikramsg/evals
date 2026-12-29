/**
 * Checks the links of tracked Markdown files: every relative link resolves to a tracked file or directory inside the
 * repository, and a skill links only inside its own directory, which is all an installed skill has, and never to a
 * README. `pnpm lint` runs it over the repository.
 */
import { execFile } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import MarkdownIt from "markdown-it";
import type { Token } from "markdown-it";

/** A problem with one link: the file it is in, relative to the root, and its line. */
export type Finding = { file: string; line: number; message: string };

type Link = { target: string; line: number };

/** The repository's root and its tracked files and directories, as `/`-separated paths relative to the root. */
type Repository = { root: string; files: ReadonlySet<string>; directories: ReadonlySet<string> };

// Linkify turns bare URLs and file names such as `README.md` into links, so they are checked too.
const markdown = new MarkdownIt({ linkify: true });
/** A skill's own file or reference, and the skill's name. */
const skillFile = /^skills\/([^/]+)\/(?:SKILL\.md$|references\/)/;
const scheme = /^[a-z][a-z\d+.-]*:/i;
const isReadme = (path: string) => basename(path).toLowerCase() === "readme.md";

/** The target of a link or image token; null for any other token. */
function targetOf(token: Token): string | null {
  const attribute = { link_open: "href", image: "src" }[token.type];
  const target = attribute === undefined ? null : token.attrGet(attribute);
  return typeof target === "string" ? target : null;
}

/** The link and image targets of one inline block, on the lines they start on. */
function inlineLinks(block: Token): Array<Link> {
  const found: Array<Link> = [];
  let line = (block.map?.[0] ?? 0) + 1;
  for (const token of block.children ?? []) {
    const target = targetOf(token);
    if (target !== null) {
      found.push({ target, line });
    }
    if (token.type === "softbreak" || token.type === "hardbreak") {
      line += 1;
    }
  }
  return found;
}

/** Every link and image target of `source`, leaving out code, which holds no links. */
function linksOf(source: string): Array<Link> {
  return markdown.parse(source, {}).flatMap(inlineLinks);
}

/** The path part of a link target: without its query and fragment, percent-decoded; undefined when it cannot be decoded. */
function pathOf(target: string): string | undefined {
  const [path = ""] = target.split(/[?#]/);
  try {
    return decodeURIComponent(path);
  } catch {
    return undefined;
  }
}

/** Whether `path` is `directory` or under it. */
function isInside(directory: string, path: string): boolean {
  const rel = relative(directory, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Whether `path`, relative to the root, is a tracked file or directory that is on disk. */
async function isTracked(repository: Repository, path: string): Promise<boolean> {
  if (path !== "" && !repository.files.has(path) && !repository.directories.has(path)) {
    return false;
  }
  return access(join(repository.root, path)).then(() => true, () => false);
}

/** What is wrong with a link from a skill to `path`, relative to the root: it leaves the skill or reaches a README. */
function skillProblems(repository: Repository, path: string, skill: string): Array<string> {
  return [
    ...(isInside(`skills/${skill}`, path) ? [] : [`leaves the ${skill} skill's directory, which is all an installed skill has`]),
    ...(repository.directories.has(path) && [...repository.files].some((file) => posix.dirname(file) === path && isReadme(file)) ? ["links to a directory with a README from a skill"] : []),
  ];
}

/** What is wrong with a relative `path` in `file`: it is absolute, leaves the repository, is not tracked, or breaks a skill rule. */
async function relativeProblems(repository: Repository, file: string, path: string, skill: string | undefined): Promise<Array<string>> {
  if (path.startsWith("/")) {
    return ["links by absolute path; link relative to the file"];
  }
  const target = resolve(repository.root, dirname(file), path);
  if (!isInside(repository.root, target)) {
    return ["leaves the repository"];
  }
  const tracked = relative(repository.root, target).split(sep).join("/");
  return [
    ...((await isTracked(repository, tracked)) ? [] : ["does not resolve to a tracked file or directory"]),
    ...(skill === undefined ? [] : skillProblems(repository, tracked, skill)),
  ];
}

/** What is wrong with the link to `target` in `file`, a file of `skill` if it is one. */
async function linkProblems(repository: Repository, file: string, target: string, skill: string | undefined): Promise<Array<string>> {
  const path = pathOf(target);
  if (path === undefined) {
    return ["is not a valid percent-encoded path"];
  }
  const readme = skill !== undefined && isReadme(path) ? ["links to a README from a skill"] : [];
  if (scheme.test(target) || target.startsWith("//") || path === "") {
    return readme;
  }
  return [...readme, ...(await relativeProblems(repository, file, path, skill))];
}

async function checkFile(repository: Repository, file: string): Promise<Array<Finding>> {
  const skill = skillFile.exec(file)?.[1];
  const links = linksOf(await readFile(join(repository.root, file), "utf8"));
  const found = await Promise.all(links.map(async ({ target, line }) =>
    (await linkProblems(repository, file, target, skill)).map((problem) => ({ file, line, message: `${target} ${problem}` })),
  ));
  return found.flat();
}

/** The parent directories of `path`, nearest last, without the root. */
function parentsOf(path: string): Array<string> {
  const parent = posix.dirname(path);
  return parent === "." ? [] : [...parentsOf(parent), parent];
}

/** The link problems of the Markdown files among `tracked`, the repository's tracked files relative to `root`. */
export async function checkMarkdown(root: string, tracked: ReadonlyArray<string>): Promise<Array<Finding>> {
  const repository: Repository = { root, files: new Set(tracked), directories: new Set(tracked.flatMap(parentsOf)) };
  const files = tracked.filter((file) => file.endsWith(".md"));
  return (await Promise.all(files.map((file) => checkFile(repository, file)))).flat();
}

async function trackedFiles(root: string): Promise<Array<string>> {
  const { stdout } = await promisify(execFile)("git", ["ls-files", "-z"], { cwd: root });
  return stdout.split("\0").filter(Boolean);
}

if (import.meta.main) {
  const root = process.cwd();
  const findings = await checkMarkdown(root, await trackedFiles(root));
  for (const { file, line, message } of findings) {
    process.stderr.write(`${file}:${line}: ${message}\n`);
  }
  process.exitCode = findings.length === 0 ? 0 : 1;
}
