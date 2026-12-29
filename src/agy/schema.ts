/**
 * What agy sends beyond the ACP SDK's types, parsed where it arrives: the models a session offers, a turn's token
 * usage, and the fields of a question form. Unknown fields pass through.
 */
import { z } from "zod";

/** A `session/new` result with the models agy offers, which ACP v1 does not define. */
export const AgyNewSession = z.looseObject({
  sessionId: z.string().min(1),
  models: z.looseObject({ availableModels: z.array(z.looseObject({ modelId: z.string() })) }).nullish(),
});

/** A `session/prompt` result with the turn's token counts, which ACP v1 does not define. */
export const AgyPromptResult = z.looseObject({
  stopReason: z.string(),
  usage: z.looseObject({ inputTokens: z.number().nullish(), outputTokens: z.number().nullish(), thoughtTokens: z.number().nullish() }).nullish(),
});
export type AgyPromptResult = z.infer<typeof AgyPromptResult>;

const Choice = z.object({ const: z.string(), title: z.string().optional(), description: z.string().optional() });

/** One field of a question form: a JSON Schema property, with its choices as an enum or titled options. */
const FormField = z.looseObject({
  type: z.string().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  enum: z.array(z.string()).optional(),
  oneOf: z.array(Choice).optional(),
  items: z.looseObject({ enum: z.array(z.string()).optional(), anyOf: z.array(Choice).optional() }).optional(),
});

/** A question the agent puts to the user, as a form. */
export const ElicitationForm = z.looseObject({
  mode: z.literal("form"),
  message: z.string(),
  requestedSchema: z.looseObject({ properties: z.record(z.string(), FormField).optional() }),
});
export type ElicitationForm = z.infer<typeof ElicitationForm>;
