/**
 * Checks the links of Markdown files: every relative link resolves, and a skill links only inside its own directory,
 * which is all an installed skill has, and never to a README. `pnpm lint` runs it over the tracked Markdown files.
 */
import { execFile } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import MarkdownIt from "markdown-it";
import type { Token } from "markdown-it";

/** A problem with one link: the file it is in, relative to the root, and its line. */
export type Finding = { file: string; line: number; message: string };

type Link = { target: string; line: number };

const markdown = new MarkdownIt();
/** A skill's own file or reference, and the skill's name. */
const skillFile = /^skills\/([^/]+)\/(?:SKILL\.md$|references\/)/;
const scheme = /^[a-z][a-z\d+.-]*:/i;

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

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

/** Whether `path` is `directory` or under it. */
function isInside(directory: string, path: string): boolean {
  const rel = relative(directory, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** What is wrong with a relative `path` in `file`: it is absolute, leaves the repository, does not resolve, or leaves the file's skill. */
async function relativeProblems(root: string, file: string, path: string, skill: string | undefined): Promise<Array<string>> {
  if (path.startsWith("/")) {
    return ["links by absolute path; link relative to the file"];
  }
  const target = resolve(root, dirname(file), path);
  if (!isInside(root, target)) {
    return ["leaves the repository"];
  }
  return [
    ...((await exists(target)) ? [] : ["does not resolve to a file or directory"]),
    ...(skill === undefined || isInside(join(root, "skills", skill), target) ? [] : [`leaves the ${skill} skill's directory, which is all an installed skill has`]),
  ];
}

/** What is wrong with the link to `target` in `file`, a file of `skill` if it is one. */
async function linkProblems(root: string, file: string, target: string, skill: string | undefined): Promise<Array<string>> {
  const path = pathOf(target);
  if (path === undefined) {
    return ["is not a valid percent-encoded path"];
  }
  const readme = skill !== undefined && basename(path).toLowerCase() === "readme.md" ? ["links to a README from a skill"] : [];
  if (scheme.test(target) || target.startsWith("//") || path === "") {
    return readme;
  }
  return [...readme, ...(await relativeProblems(root, file, path, skill))];
}

async function checkFile(root: string, file: string): Promise<Array<Finding>> {
  const skill = skillFile.exec(file)?.[1];
  const links = linksOf(await readFile(join(root, file), "utf8"));
  const found = await Promise.all(links.map(async ({ target, line }) =>
    (await linkProblems(root, file, target, skill)).map((problem) => ({ file, line, message: `${target} ${problem}` })),
  ));
  return found.flat();
}

/** The link problems of `files`, paths relative to `root`. */
export async function checkMarkdown(root: string, files: ReadonlyArray<string>): Promise<Array<Finding>> {
  return (await Promise.all(files.map((file) => checkFile(root, file)))).flat();
}

async function trackedMarkdown(root: string): Promise<Array<string>> {
  const { stdout } = await promisify(execFile)("git", ["ls-files", "-z", "--", "*.md"], { cwd: root });
  return stdout.split("\0").filter(Boolean);
}

if (import.meta.main) {
  const root = process.cwd();
  const findings = await checkMarkdown(root, await trackedMarkdown(root));
  for (const { file, line, message } of findings) {
    process.stderr.write(`${file}:${line}: ${message}\n`);
  }
  process.exitCode = findings.length === 0 ? 0 : 1;
}
