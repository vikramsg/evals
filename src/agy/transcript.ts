/**
 * What an agy session has said so far: ACP updates parsed once into agent events, and a pure record of the response,
 * the tool calls and the files read. Nothing here talks to agy.
 */
import type { SessionUpdate, ToolCallUpdate } from "@agentclientprotocol/sdk";
import type { AskedQuestion } from "../models.ts";
import { workspacePath } from "../session.ts";
import type { ElicitationForm } from "./schema.ts";

/** One tool call as agy has described it so far: its ACP kind, title, the paths it names and its raw input. */
export type ToolCall = { id: string; kind: string | undefined; title: string | undefined; paths: ReadonlyArray<string>; rawInput: unknown };

/** What one update says about a tool call; an update repeats only what changed. */
export type ToolCallPatch = Pick<ToolCall, "id"> & Partial<Omit<ToolCall, "id">>;

/** An update the session acts on: agent text, or news of a tool call. */
export type AgentEvent = { kind: "text"; text: string } | { kind: "tool"; patch: ToolCallPatch };

/** The response so far, every tool call by ID, and the workspace paths the agent read. */
export type Transcript = {
  response: string;
  /** Whether a tool call came after the last text, so the next text starts a new message. */
  afterTool: boolean;
  calls: ReadonlyMap<string, ToolCall>;
  filesRead: ReadonlySet<string>;
};

export const emptyTranscript: Transcript = { response: "", afterTool: false, calls: new Map(), filesRead: new Set() };

/** The patch a tool call or its update carries. */
export function toolCallPatch(update: Omit<ToolCallUpdate, "title" | "kind"> & { title?: string | null; kind?: string | null }): ToolCallPatch {
  const { kind, title, locations, rawInput } = update;
  return {
    id: update.toolCallId,
    ...(typeof kind === "string" && { kind }),
    ...(typeof title === "string" && { title }),
    ...(Array.isArray(locations) && { paths: locations.map((location) => location.path) }),
    ...(rawInput !== undefined && { rawInput }),
  };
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

function mergeCall(known: ToolCall | undefined, patch: ToolCallPatch): ToolCall {
  return {
    id: patch.id,
    kind: patch.kind ?? known?.kind,
    title: patch.title ?? known?.title,
    paths: patch.paths ?? known?.paths ?? [],
    rawInput: patch.rawInput ?? known?.rawInput,
  };
}

/** The transcript after a tool call patch, and the call as it now stands; a read adds the paths it names, relative to `workspace`. */
export function recordToolCall(transcript: Transcript, patch: ToolCallPatch, workspace: string): { transcript: Transcript; call: ToolCall } {
  const call = mergeCall(transcript.calls.get(patch.id), patch);
  const calls = new Map(transcript.calls).set(call.id, call);
  const read = call.kind === "read" ? call.paths.map((path) => workspacePath(workspace, path)) : [];
  const afterTool = transcript.afterTool || !transcript.calls.has(patch.id);
  return { transcript: { ...transcript, afterTool, calls, filesRead: new Set([...transcript.filesRead, ...read]) }, call };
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
