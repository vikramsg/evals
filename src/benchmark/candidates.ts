/**
 * Candidate context changes Δ outside a benchmark: read from the files `--candidate` names, a `ContextChange` JSON file or a
 * unified diff, and written out by a search as both, for `evals compare` and for people to read.
 */
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { applyPatch, createTwoFilesPatch, formatPatch, parsePatch } from "diff";
import type { StructuredPatch } from "diff";
import { z } from "zod";
import { applyEdits } from "./fixture.ts";
import type { Tree } from "./fixture.ts";
import { safeParseJson } from "../json.ts";
import { ContextChange, FixturePath } from "../models.ts";
import type { Context, FileEdit } from "../models.ts";

/** The fixture path a patch's file name names, without Git's `a/` or `b/` prefix; null for `/dev/null`. */
function patchPath(name: string | undefined, prefix: "a/" | "b/", source: string): string | null {
  if (name === undefined || name === "") {
    throw new Error(`${source}: every file in the patch needs its --- and +++ file names`);
  }
  if (name === "/dev/null") {
    return null;
  }
  const path = FixturePath.safeParse(name.startsWith(prefix) ? name.slice(prefix.length) : name);
  if (!path.success) {
    throw new Error(`${source}: ${name} is not a relative path inside the fixture`);
  }
  return path.data;
}

/** Whether one file's patch moves a file: a rename, a copy, or different paths before and after. */
function movesFile(file: StructuredPatch, before: string | null, after: string | null): boolean {
  return file.isRename === true || file.isCopy === true || (before !== null && after !== null && before !== after);
}

/** What one file's patch does to the fixture: adds, deletes or changes a file at `path`. */
type PatchTarget = { kind: "add"; path: string } | { kind: "delete"; path: string } | { kind: "patch"; path: string };

/** What one file's patch does. Throws on a binary, empty, renamed or copied file. */
function patchTarget(file: StructuredPatch, source: string): PatchTarget {
  if (file.isBinary || file.hunks.length === 0) {
    throw new Error(`${source}: every file in the patch needs a text hunk`);
  }
  const before = patchPath(file.oldFileName, "a/", source);
  const after = patchPath(file.newFileName, "b/", source);
  if (movesFile(file, before, after)) {
    throw new Error(`${source}: renamed or copied files are not supported; patch ${before ?? after} as a delete and an add`);
  }
  if (before === null) {
    if (after === null) {
      throw new Error(`${source}: a file in the patch goes from /dev/null to /dev/null`);
    }
    return { kind: "add", path: after };
  }
  return after === null ? { kind: "delete", path: before } : { kind: "patch", path: after };
}

/** The edit one file's patch makes: an add from `/dev/null`, a delete to `/dev/null`, or a patch of an existing file. */
function patchEdit(file: StructuredPatch, source: string): FileEdit {
  const target = patchTarget(file, source);
  switch (target.kind) {
    case "add": {
      const content = applyPatch("", file);
      if (content === false) {
        throw new Error(`${source}: the patch that adds ${target.path} does not apply to an empty file`);
      }
      return { kind: "add", path: target.path, content, ...(file.newMode === "100755" && { executable: true }) };
    }
    case "delete":
      return { kind: "delete", path: target.path };
    case "patch":
      return { kind: "patch", path: target.path, patch: formatPatch(file) };
  }
}

/** The context change a unified diff makes, one edit per file. */
function patchChange(text: string, description: string, source: string): ContextChange {
  const [first, ...rest] = parsePatch(text).map((file) => patchEdit(file, source));
  if (first === undefined) {
    throw new Error(`${source}: the patch changes no file`);
  }
  return { description, edits: [first, ...rest] };
}

function jsonChange(text: string, source: string): ContextChange {
  const parsed = safeParseJson(text, ContextChange);
  if (parsed.kind === "json") {
    throw new Error(`${source} is not valid JSON: ${parsed.error.message}`, { cause: parsed.error });
  }
  if (parsed.kind === "schema") {
    throw new Error(`${source} is not a valid context change:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

/**
 * Reads candidate `name`'s context change from `source`: a `.json` file holds a `ContextChange`; a `.patch` or `.diff`
 * file holds a unified diff against the fixture, which may add and delete files but not rename them.
 */
export async function loadCandidate(name: string, source: string, read = (path: string) => readFile(path, "utf8")): Promise<ContextChange> {
  const extension = extname(source);
  switch (extension) {
    case ".json":
      return jsonChange(await read(source), source);
    case ".patch":
    case ".diff":
      return patchChange(await read(source), `${name} from ${basename(source)}`, source);
    default:
      throw new Error(`candidate ${name}: ${source} must be a .json context change or a .patch or .diff unified diff`);
  }
}

/** A unified diff of what `change` does to the starting `contexts`, with Git's `a/` and `b/` prefixes. */
export function changePatch(contexts: ReadonlyArray<Context>, change: ContextChange): string {
  const before: Tree = new Map(contexts.map(({ path, content }) => [path, { content: Buffer.from(content), executable: false }]));
  const after = applyEdits(before, change.edits);
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  return paths.flatMap((path) => {
    const old = before.get(path)?.content.toString();
    const next = after.get(path)?.content.toString();
    return old === next ? [] : [createTwoFilesPatch(old === undefined ? "/dev/null" : `a/${path}`, next === undefined ? "/dev/null" : `b/${path}`, old ?? "", next ?? "")];
  }).join("");
}
