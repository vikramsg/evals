/**
 * The one place evals decodes JSON text; every value is parsed with a schema right away. Also the JSON reply format
 * judge and optimizer prompts ask a model for.
 */
import type { z } from "zod";

/** JSON text parsed with a schema: its value, or why it is not one — malformed JSON or a value the schema rejects. */
export type JsonParseResult<T> =
  | { kind: "ok"; data: T }
  | { kind: "json"; error: Error }
  | { kind: "schema"; error: z.ZodError };

/** `text` decoded as JSON and parsed with `schema`, without throwing. */
export function safeParseJson<T>(text: string, schema: z.ZodType<T>): JsonParseResult<T> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { kind: "json", error: error instanceof Error ? error : new Error(String(error)) };
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? { kind: "ok", data: parsed.data } : { kind: "schema", error: parsed.error };
}

/** `text` decoded as JSON and parsed with `schema`. Throws `JSON.parse`'s one-line error, or the schema's `ZodError`. */
export function parseJson<T>(text: string, schema: z.ZodType<T>): T {
  const parsed = safeParseJson(text, schema);
  if (parsed.kind !== "ok") {
    throw parsed.error;
  }
  return parsed.data;
}

/** The closing instruction of a prompt whose answer must be one JSON value matching `schema`. */
export function jsonReplyInstruction(schema: object): string {
  return `# Answer format\n\nAnswer with one JSON value and nothing else, matching this JSON schema:\n\n${JSON.stringify(schema)}`;
}

/** A reply without the one markdown code fence around it, if it has one. */
export function unfence(reply: string): string {
  return /^\s*```[\w-]*\n([\s\S]*?)\n```\s*$/.exec(reply)?.[1] ?? reply;
}
