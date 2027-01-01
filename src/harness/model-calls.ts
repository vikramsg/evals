/**
 * Judge and optimizer calls to a model, whichever host answers them, and the reply format they ask for. The host
 * OpenCode answers them; `harness/index.ts` opens it.
 */
import type { ModelReport } from "../models.ts";

/** One model call outside a session: the prompt's answer, its cost and its tokens. */
export type ModelCaller = (prompt: string, signal?: AbortSignal) => Promise<ModelReport>;

/** Calls to one model on a host opened for it alone. Dispose it to stop the host. */
export type SingleModelAccess = AsyncDisposable & { call: ModelCaller };

/** The closing instruction of a prompt whose answer must be one JSON value matching `schema`. */
export function jsonReplyInstruction(schema: object): string {
  return `# Answer format\n\nAnswer with one JSON value and nothing else, matching this JSON schema:\n\n${JSON.stringify(schema)}`;
}

/** A reply without the one markdown code fence around it, if it has one. */
export function unfence(reply: string): string {
  return /^\s*```[\w-]*\n([\s\S]*?)\n```\s*$/.exec(reply)?.[1] ?? reply;
}
