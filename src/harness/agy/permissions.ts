/**
 * Which tool calls an agy session may make when agy asks. The workspace bound and the refusals come first; the
 * harness's permission rules decide the rest as OpenCode reads them: for each resource the last matching rule wins,
 * a call is denied when any of its resources is, and a call no rule matches is allowed.
 */
import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { PermissionRule } from "../../models.ts";
import { workspacePath } from "../session.ts";
import type { ToolKind } from "./schema.ts";
import type { ToolCall } from "./transcript.ts";

/** A tool call agy asks to make, as parsed where it arrived. */
export type ToolRequest = Omit<ToolCall, "id" | "status">;

/**
 * Where a session may reach: it reads and writes `workspace`, only reads `readOnly`, and never touches `denied`, such as
 * agy's own data directory with its sign-in.
 */
export type PermissionScope = { workspace: string; readOnly: ReadonlyArray<string>; denied: ReadonlyArray<string> };

export type Decision = { allow: boolean; reason: string };

/** The permission action each tool kind is checked as. */
const actions: Record<ToolKind, string> = { read: "read", edit: "edit", delete: "edit", move: "edit", execute: "bash", search: "grep", fetch: "webfetch", other: "other" };
const readKinds: ReadonlySet<ToolKind> = new Set(["read", "search"]);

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

async function outsideScope(request: ToolRequest, scope: PermissionScope): Promise<string | undefined> {
  const denied = await Promise.all(scope.denied.map(realLocation));
  const readOnly = await Promise.all(scope.readOnly.map(realLocation));
  for (const path of request.paths) {
    const location = await realLocation(resolve(scope.workspace, path));
    if (denied.some((directory) => within(directory, location))) {
      return `${path} is in agy's data directory`;
    }
    if (within(scope.workspace, location)) {
      continue;
    }
    if (readKinds.has(request.kind) && readOnly.some((directory) => within(directory, location))) {
      continue;
    }
    return `${path} is outside the workspace`;
  }
  return undefined;
}

/**
 * Why a request is refused whatever the rules say, or undefined when nothing refuses it outright: a web fetch, an MCP
 * tool, or a command that asks to run outside agy's sandbox. A URL in a command or file is not a fetch; agy's sandbox
 * keeps commands off the network.
 */
function refusal(request: ToolRequest): string | undefined {
  if (request.kind === "fetch") {
    return "sessions fetch nothing from the web";
  }
  if (request.mcp) {
    return "sessions call no MCP tools";
  }
  if (request.kind === "execute" && request.bypassSandbox) {
    return "commands run only inside agy's sandbox";
  }
  return undefined;
}

/** What the rules are matched against: an `execute` call's command, else its workspace-relative paths, else its title. */
function ruleResources(request: ToolRequest, workspace: string): Array<string> {
  const command = request.kind === "execute" ? (request.command ?? request.title) : undefined;
  if (command !== undefined) {
    return [command];
  }
  return request.paths.length > 0 ? request.paths.map((path) => workspacePath(workspace, path)) : [request.title ?? "*"];
}

/** Whether agy may make `request` in `scope` under the harness's `rules`, and why. */
export async function decidePermission(request: ToolRequest, scope: PermissionScope, rules: ReadonlyArray<PermissionRule>): Promise<Decision> {
  const refused = refusal(request) ?? (await outsideScope(request, scope));
  if (refused !== undefined) {
    return { allow: false, reason: refused };
  }
  return ruleEffect(rules, actions[request.kind], ruleResources(request, scope.workspace)) === "deny"
    ? { allow: false, reason: "the harness's permissions deny it" }
    : { allow: true, reason: "allowed" };
}
