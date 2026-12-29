/** The part of the Agent Client Protocol (ACP) an agy session uses, as agy sends it. Unknown fields pass through. */
import { z } from "zod";

export const InitializeResult = z.looseObject({ protocolVersion: z.number() });

export const NewSessionResult = z.looseObject({
  sessionId: z.string().min(1),
  models: z.looseObject({ availableModels: z.array(z.looseObject({ modelId: z.string() })) }).nullish(),
});

/** Token counts of one prompt turn. */
const Usage = z.looseObject({
  inputTokens: z.number().nullish(),
  outputTokens: z.number().nullish(),
  thoughtTokens: z.number().nullish(),
});

/** Why a prompt turn ended, such as `end_turn` or `cancelled`. */
export const PromptResult = z.looseObject({ stopReason: z.string(), usage: Usage.nullish() });
export type PromptResult = z.infer<typeof PromptResult>;

const Location = z.looseObject({ path: z.string() });

/** What a tool call or its update says about the call; an update repeats only what changed. */
export const ToolCallFields = z.looseObject({
  toolCallId: z.string(),
  title: z.string().nullish(),
  kind: z.string().nullish(),
  locations: z.array(Location).nullish(),
  rawInput: z.unknown().optional(),
});
export type ToolCallFields = z.infer<typeof ToolCallFields>;

export const SessionUpdate = z.discriminatedUnion("sessionUpdate", [
  z.looseObject({ sessionUpdate: z.literal("agent_message_chunk"), content: z.looseObject({ type: z.string(), text: z.string().optional() }) }),
  ToolCallFields.extend({ sessionUpdate: z.literal("tool_call") }),
  ToolCallFields.extend({ sessionUpdate: z.literal("tool_call_update") }),
]);
export type SessionUpdate = z.infer<typeof SessionUpdate>;

/** A `session/update` notification; updates of other kinds are not read. */
export const SessionNotification = z.looseObject({ sessionId: z.string(), update: z.looseObject({ sessionUpdate: z.string() }) });

export const PermissionOption = z.looseObject({ optionId: z.string(), kind: z.string() });

export const RequestPermission = z.looseObject({
  sessionId: z.string(),
  toolCall: ToolCallFields,
  options: z.array(PermissionOption),
});

/** One field of an elicitation's form: a JSON Schema property. */
const FormField = z.looseObject({
  type: z.string().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  enum: z.array(z.string()).optional(),
  oneOf: z.array(z.looseObject({ const: z.string(), title: z.string().optional(), description: z.string().optional() })).optional(),
  items: z.looseObject({ enum: z.array(z.string()).optional(), anyOf: z.array(z.looseObject({ const: z.string(), title: z.string().optional() })).optional() }).optional(),
});

/** A question the agent puts to the user, as a form. */
export const Elicitation = z.looseObject({
  message: z.string(),
  requestedSchema: z.looseObject({ properties: z.record(z.string(), FormField).optional() }).optional(),
});
export type Elicitation = z.infer<typeof Elicitation>;
