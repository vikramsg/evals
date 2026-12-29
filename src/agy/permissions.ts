/**
 * Which tool calls an agy session may make when agy asks. The workspace bound and the refusals come first; the
 * harness's permission rules decide the rest as OpenCode reads them: for each resource the last matching rule wins,
 * a call is denied when any of its resources is, and a call no rule matches is allowed.
 */
import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import type { PermissionRule } from "../models.ts";
import { workspacePath } from "../session.ts";
import type { ToolCall } from "./transcript.ts";

/** A tool call agy asks to make: its ACP tool kind, title, the paths it names and its raw input. */
export type ToolRequest = Omit<ToolCall, "id">;

/**
 * Where a session may reach: it reads and writes `workspace`, only reads `readOnly`, and never touches `denied`, such as
 * agy's own data directory with its sign-in.
 */
export type PermissionScope = { workspace: string; readOnly: ReadonlyArray<string>; denied: ReadonlyArray<string> };

export type Decision = { allow: boolean; reason: string };

/** The permission action each ACP tool kind is checked as; another kind is checked under its own name. */
const actions: Record<string, string> = { read: "read", edit: "edit", delete: "edit", move: "edit", execute: "bash", search: "grep", fetch: "webfetch" };
const readKinds = new Set(["read", "search"]);

/** OpenCode's wildcard: `*` matches anything, `?` one character, and a trailing ` *` may match nothing, so `git push *` matches `git push`. */
function glob(pattern: string): RegExp {
  const escaped = pattern.replaceAll(/[.+^${}()|[\]\\]/g, String.raw`\$&`).replaceAll("*", ".*").replaceAll("?", ".");
  return new RegExp(`^${escaped.endsWith(" .*") ? `${escaped.slice(0, -3)}( .*)?` : escaped}$`, "s");
}

/**
 * What the rules say about `action` on `resources`: each resource takes the effect of the last rule matching it, and
 * `deny` on any resource denies; undefined when no rule matches any resource.
 */
export function ruleEffect(rules: ReadonlyArray<PermissionRule>, action: string, resources: ReadonlyArray<string>): "allow" | "deny" | undefined {
  const effects = new Set(resources.map((resource) => rules.findLast((rule) => glob(rule.action).test(action) && glob(rule.resource).test(resource))?.effect));
  if (effects.has("deny")) {
    return "deny";
  }
  return effects.has("allow") ? "allow" : undefined;
}

/** A raw input with named fields; agy's raw inputs are JSON. */
const InputFields = z.record(z.string(), z.json());

/** String values of the raw input's fields whose names say they hold a path, such as `file_path` or `cwd`. */
function inputPaths(rawInput: unknown): Array<string> {
  const fields = InputFields.safeParse(rawInput);
  if (!fields.success) {
    return [];
  }
  return Object.entries(fields.data).flatMap(([key, value]) => {
    if (!/path|file|dir|cwd/i.test(key)) {
      return [];
    }
    return (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === "string" && item !== "");
  });
}

/** The command an `execute` call runs, as its raw input or title gives it. */
function commandOf(request: ToolRequest): string | undefined {
  const fields = InputFields.safeParse(request.rawInput);
  if (fields.success) {
    const command = Object.entries(fields.data).find(([key]) => /command|cmd/i.test(key))?.[1];
    if (typeof command === "string") {
      return command;
    }
    if (Array.isArray(command) && command.every((part) => typeof part === "string")) {
      return command.join(" ");
    }
  }
  return request.title;
}

/** `path` with every symlink in its longest existing prefix resolved, so a link cannot lead out of a directory unseen. */
async function realLocation(path: string): Promise<string> {
  const rest: Array<string> = [];
  let current = path;
  for (;;) {
    try {
      return join(await realpath(current), ...rest.toReversed());
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return path;
      }
      rest.push(basename(current));
      current = parent;
    }
  }
}

const within = (directory: string, path: string) => path === directory || path.startsWith(directory.endsWith(sep) ? directory : `${directory}${sep}`);

async function outsideScope(request: ToolRequest, paths: ReadonlyArray<string>, scope: PermissionScope): Promise<string | undefined> {
  const denied = await Promise.all(scope.denied.map(realLocation));
  const readOnly = await Promise.all(scope.readOnly.map(realLocation));
  for (const path of paths) {
    const location = await realLocation(resolve(scope.workspace, path));
    if (denied.some((directory) => within(directory, location))) {
      return `${path} is in agy's data directory`;
    }
    if (within(scope.workspace, location)) {
      continue;
    }
    if (readKinds.has(request.kind ?? "") && readOnly.some((directory) => within(directory, location))) {
      continue;
    }
    return `${path} is outside the workspace`;
  }
  return undefined;
}

/** Why a request is refused whatever the rules say, or undefined when nothing refuses it outright. */
function refusal(request: ToolRequest): string | undefined {
  const text = `${request.title ?? ""}\n${JSON.stringify(request.rawInput ?? null)}`;
  if (request.kind === "fetch") {
    return "sessions fetch nothing from the web";
  }
  if (/\bmcp\b|mcp[_-]/i.test(request.title ?? "")) {
    return "sessions call no MCP tools";
  }
  if (/\b[a-z][a-z0-9+.-]*:\/\/\S/i.test(text)) {
    return "sessions reach no URLs";
  }
  if (request.kind === "execute" && /bypass_?sandbox|unsandboxed/i.test(text)) {
    return "commands run only inside agy's sandbox";
  }
  return undefined;
}

/** What the rules are matched against: an `execute` call's command, else its workspace-relative paths, else its title. */
function ruleResources(request: ToolRequest, paths: ReadonlyArray<string>, workspace: string): Array<string> {
  const command = request.kind === "execute" ? commandOf(request) : undefined;
  if (command !== undefined) {
    return [command];
  }
  return paths.length > 0 ? paths.map((path) => workspacePath(workspace, path)) : [request.title ?? "*"];
}

/** Whether agy may make `request` in `scope` under the harness's `rules`, and why. */
export async function decidePermission(request: ToolRequest, scope: PermissionScope, rules: ReadonlyArray<PermissionRule>): Promise<Decision> {
  const paths = [...request.paths, ...inputPaths(request.rawInput)];
  const refused = refusal(request) ?? (await outsideScope(request, paths, scope));
  if (refused !== undefined) {
    return { allow: false, reason: refused };
  }
  const kind = request.kind ?? "other";
  return ruleEffect(rules, actions[kind] ?? kind, ruleResources(request, paths, scope.workspace)) === "deny"
    ? { allow: false, reason: "the harness's permissions deny it" }
    : { allow: true, reason: "allowed" };
}
