/**
 * What an agy session has said so far: ACP updates parsed once into agent events, and a pure record of the response,
 * the tool calls and the files read. Nothing here talks to agy.
 */
import type { SessionUpdate, ToolCallStatus, ToolCallUpdate } from "@agentclientprotocol/sdk";
import type { z } from "zod";
import type { AskedQuestion } from "../../models.ts";
import { workspacePath } from "../session.ts";
import { ToolInput, ToolKind } from "./schema.ts";
import type { ElicitationForm } from "./schema.ts";

/**
 * One tool call as agy has described it so far: its kind, title and status, the paths it names in its locations or
 * raw input, the command it runs, whether it asks to run outside agy's sandbox, and whether it is an MCP tool.
 */
export type ToolCall = {
  id: string;
  kind: ToolKind;
  title: string | undefined;
  status: ToolCallStatus | undefined;
  paths: ReadonlyArray<string>;
  command: string | undefined;
  bypassSandbox: boolean;
  mcp: boolean;
};

/** What one update says about a tool call; an update repeats only what changed. */
export type ToolCallPatch = Pick<ToolCall, "id"> & Partial<Omit<ToolCall, "id">>;

/** An update the session acts on: agent text, or news of a tool call. */
export type AgentEvent = { kind: "text"; text: string } | { kind: "tool"; patch: ToolCallPatch };

/** The response so far, every tool call by ID, and the calls the session denied. */
export type Transcript = {
  response: string;
  /** Whether a tool call came after the last text, so the next text starts a new message. */
  afterTool: boolean;
  calls: ReadonlyMap<string, ToolCall>;
  denied: ReadonlySet<string>;
};

export const emptyTranscript: Transcript = { response: "", afterTool: false, calls: new Map(), denied: new Set() };

/** A tool call update as agy sends it; its kind may be one ACP does not define, such as `mcp`. */
type ToolCallUpdateInput = Omit<ToolCallUpdate, "title" | "kind"> & { title?: string | null; kind?: string | null };

const strings = (value: z.core.util.JSONType) =>
  (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === "string" && item !== "");

/** The command a raw input field holds: a string, or its argument list joined. */
function commandText(value: z.core.util.JSONType | undefined): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  const parts = value === undefined ? [] : strings(value);
  return parts.length > 0 ? parts.join(" ") : undefined;
}

/** What a raw input names: path-like fields such as `file_path` or `cwd`, the command, and a request to bypass the sandbox. */
function inputFields(rawInput: unknown): Pick<ToolCallPatch, "command" | "bypassSandbox"> & { paths: Array<string> } {
  const fields = Object.entries(ToolInput.safeParse(rawInput).data ?? {});
  const command = commandText(fields.find(([key]) => /command|cmd/i.test(key))?.[1]);
  const bypassSandbox = fields.some(([key, value]) => /^(bypass_?sandbox|unsandboxed)$/i.test(key) && value === true);
  return {
    paths: fields.flatMap(([key, value]) => (/path|file|dir|cwd/i.test(key) ? strings(value) : [])),
    ...(command !== undefined && { command }),
    ...(bypassSandbox && { bypassSandbox }),
  };
}

/** The kind, title, status and MCP flag an update gives. */
function describedFields({ kind, title, status }: ToolCallUpdateInput): Pick<ToolCallPatch, "kind" | "title" | "status" | "mcp"> {
  const mcp = kind === "mcp" || /^mcp[_-]/i.test(title ?? "");
  return {
    ...(typeof kind === "string" && { kind: ToolKind.catch("other").parse(kind) }),
    ...(typeof title === "string" && { title }),
    ...(typeof status === "string" && { status }),
    ...(mcp && { mcp }),
  };
}

/** The patch a tool call or its update carries, with its raw input parsed into the fields the session reads. */
export function toolCallPatch(update: ToolCallUpdateInput): ToolCallPatch {
  const { paths: inputPaths, ...input } = inputFields(update.rawInput);
  const paths = [...(update.locations ?? []).map((location) => location.path), ...inputPaths];
  return { id: update.toolCallId, ...describedFields(update), ...input, ...(paths.length > 0 && { paths }) };
}

/** The event an ACP session update is, or undefined for one the session does not act on. */
export function agentEvent(update: SessionUpdate): AgentEvent | undefined {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return update.content.type === "text" && update.content.text !== "" ? { kind: "text", text: update.content.text } : undefined;
    case "tool_call":
    case "tool_call_update":
      return { kind: "tool", patch: toolCallPatch(update) };
    default:
      return undefined;
  }
}

const blankCall = (id: string): ToolCall => ({ id, kind: "other", title: undefined, status: undefined, paths: [], command: undefined, bypassSandbox: false, mcp: false });

/** The tool call as it stands once `patch` is applied, without recording it. */
export const callAfter = (transcript: Transcript, patch: ToolCallPatch): ToolCall => ({ ...blankCall(patch.id), ...transcript.calls.get(patch.id), ...patch });

/** The transcript after a tool call patch. */
export function recordToolCall(transcript: Transcript, patch: ToolCallPatch): Transcript {
  const call = callAfter(transcript, patch);
  const afterTool = transcript.afterTool || !transcript.calls.has(patch.id);
  return { ...transcript, afterTool, calls: new Map(transcript.calls).set(call.id, call) };
}

/** The transcript after the session denied the call `id`, which then counts neither as a step nor as a read. */
export const recordDenied = (transcript: Transcript, id: string): Transcript => ({ ...transcript, denied: new Set(transcript.denied).add(id) });

const allowedCalls = (transcript: Transcript) => [...transcript.calls.values()].filter((call) => !transcript.denied.has(call.id));

/** The steps a session took: each distinct tool call the session did not deny. */
export const stepsTaken = (transcript: Transcript) => allowedCalls(transcript).length;

/** The paths of reads the session allowed and agy did not fail, relative to `workspace`. */
export function filesRead(transcript: Transcript, workspace: string): Array<string> {
  const reads = allowedCalls(transcript).filter((call) => call.kind === "read" && call.status !== "failed");
  return [...new Set(reads.flatMap((call) => call.paths.map((path) => workspacePath(workspace, path))))];
}

/** The transcript after agent text: text after a tool call starts a new message, so the response is the last one. */
export function recordText(transcript: Transcript, text: string): Transcript {
  return { ...transcript, response: transcript.afterTool ? text : transcript.response + text, afterTool: false };
}

const option = ({ const: value, title, description }: { const: string; title?: string | undefined; description?: string | undefined }) =>
  ({ label: title ?? value, ...(description !== undefined && { description }) });

type FormField = NonNullable<ElicitationForm["requestedSchema"]["properties"]>[string];

function fieldOptions(field: FormField): AskedQuestion["options"] {
  const choices = field.oneOf ?? field.items?.anyOf;
  if (choices !== undefined) {
    return choices.map(option);
  }
  return (field.enum ?? field.items?.enum ?? []).map((label) => ({ label }));
}

/** The questions of an elicitation form, one per field, or its message alone when it has no fields. */
export function askedQuestions(form: ElicitationForm): Array<AskedQuestion> {
  const fields = Object.entries(form.requestedSchema.properties ?? {});
  if (fields.length === 0) {
    return [{ header: "", question: form.message, options: [], multiple: false, custom: true }];
  }
  return fields.map(([key, field]) => {
    const options = fieldOptions(field);
    return { header: field.title ?? key, question: field.description ?? form.message, options, multiple: field.type === "array", custom: options.length === 0 };
  });
}
