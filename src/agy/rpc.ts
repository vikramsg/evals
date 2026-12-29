/** A JSON-RPC 2.0 peer over newline-delimited JSON streams, such as an ACP agent's stdio. */
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";

const Id = z.union([z.number(), z.string()]);
const RpcError = z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() });

/** Every message either side sends: a request, a notification, or a response to a request. */
const Envelope = z.object({
  jsonrpc: z.literal("2.0"),
  id: Id.nullish(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: RpcError.optional(),
});

export type RpcHandlers = {
  /** Answers a request from the other side; a rejection becomes an error response, and undefined an unknown method. */
  request(method: string, params: unknown): Promise<object> | undefined;
  notification(method: string, params: unknown): void;
};

export type RpcPeer = {
  /** Sends a request and resolves with its result, validated by `schema`. */
  request<T>(method: string, params: unknown, schema: z.ZodType<T>): Promise<T>;
  notify(method: string, params: unknown): void;
  /** Resolves when the other side's output ends; every request still waiting is rejected then. */
  closed: Promise<void>;
};

/**
 * Connects to the peer that writes `input` and reads `output`. A line that is not a JSON-RPC message fails every
 * waiting request, as the other side no longer speaks the protocol.
 */
export function connectRpc(input: Readable, output: Writable, handlers: RpcHandlers): RpcPeer {
  let next = 1;
  let failure: Error | undefined;
  const waiting = new Map<number | string, { method: string; resolve(result: unknown): void; reject(error: Error): void }>();
  const send = (message: object) => {
    if (output.writable) {
      output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    }
  };
  const fail = (error: Error) => {
    failure ??= error;
    for (const pending of waiting.values()) {
      pending.reject(failure);
    }
    waiting.clear();
  };
  const answer = async (id: number | string, method: string, params: unknown) => {
    const answering = handlers.request(method, params);
    if (answering === undefined) {
      send({ id, error: { code: -32_601, message: `method not found: ${method}` } });
      return;
    }
    try {
      send({ id, result: (await answering) ?? null });
    } catch (error) {
      send({ id, error: { code: -32_603, message: error instanceof Error ? error.message : String(error) } });
    }
  };
  const receive = (line: string) => {
    if (line.trim() === "") {
      return;
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch {
      fail(new Error(`the agent wrote a line that is not JSON: ${line.slice(0, 200)}`));
      return;
    }
    const parsed = Envelope.safeParse(decoded);
    if (!parsed.success) {
      fail(new Error(`the agent wrote a message that is not JSON-RPC: ${line.slice(0, 200)}`));
      return;
    }
    const message = parsed.data;
    if (message.method !== undefined) {
      if (message.id === undefined || message.id === null) {
        handlers.notification(message.method, message.params);
      } else {
        void answer(message.id, message.method, message.params);
      }
      return;
    }
    const pending = message.id === undefined || message.id === null ? undefined : waiting.get(message.id);
    if (pending === undefined || message.id === undefined || message.id === null) {
      return;
    }
    waiting.delete(message.id);
    if (message.error !== undefined) {
      pending.reject(new Error(`${pending.method} failed (${message.error.code}): ${message.error.message}`));
    } else {
      pending.resolve(message.result);
    }
  };
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on("line", receive);
  const closed = new Promise<void>((resolve) => {
    lines.on("close", () => {
      fail(new Error("the agent closed its output"));
      resolve();
    });
  });
  return {
    async request(method, params, schema) {
      if (failure !== undefined) {
        throw failure;
      }
      const id = next++;
      const result = await new Promise<unknown>((resolve, reject) => {
        waiting.set(id, { method, resolve, reject });
        send({ id, method, params });
      });
      const parsed = schema.safeParse(result);
      if (!parsed.success) {
        throw new Error(`unexpected ${method} result: ${z.prettifyError(parsed.error)}`);
      }
      return parsed.data;
    },
    notify: (method, params) => send({ method, params }),
    closed,
  };
}
