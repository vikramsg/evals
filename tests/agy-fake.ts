import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { z } from "zod";
import type { AgyEffects } from "../src/agy/session.ts";

/** What a fake agy's prompt turn can do while it runs. */
export type FakeTurn = {
  /** The session's working directory. */
  workspace: string;
  /** Sends a `session/update` notification with `update`. */
  update(update: object): void;
  /** Sends a request to the client and resolves with its result. */
  request(method: string, params: object): Promise<z.core.util.JSONType>;
  /** Resolves once the client sends `session/cancel`. */
  cancelled: Promise<void>;
  /** Whether the client has sent `session/cancel`. */
  isCancelled(): boolean;
};

export type FakeAgy = {
  /** The models `session/new` offers. */
  models?: ReadonlyArray<string>;
  /** Runs the prompt turn and returns its result; defaults to answering "Done." with usage. */
  prompt?: (turn: FakeTurn) => Promise<object>;
  /** An error response per method, instead of its result. */
  errors?: Record<string, { code: number; message: string }>;
  /** Whether agy exits once its input closes; a hung agy only stops when killed. */
  exitsOnClose?: boolean;
};

const Message = z.object({ id: z.union([z.number(), z.string()]).optional(), method: z.string().optional(), params: z.unknown().optional(), result: z.json().optional(), error: z.json().optional() });

const answered = async (turn: FakeTurn) => {
  turn.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
  return { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 2 } };
};

/**
 * agy as an in-process ACP server over a pair of streams, recording each start, each message the client sends and
 * each kill.
 */
export function fakeAgy(fake: FakeAgy = {}, overrides: Partial<AgyEffects> = {}) {
  const starts: Array<{ argv: ReadonlyArray<string>; cwd: string; env: Record<string, string> }> = [];
  const received: Array<{ method: string; params: unknown }> = [];
  let kills = 0;
  let inputClosed = 0;
  const effects: AgyEffects = {
    env: { PATH: "/usr/bin:/bin", HOME: "/home/user" },
    dataDirectory: "/home/user/.gemini",
    graceMs: 200,
    ...overrides,
    start(argv, options) {
      starts.push({ argv, ...options });
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const exited = Promise.withResolvers<void>();
      const exit = () => {
        stdout.end();
        exited.resolve();
      };
      const cancelled = Promise.withResolvers<void>();
      let isCancelled = false;
      let next = 1;
      const waiting = new Map<number, (result: z.core.util.JSONType) => void>();
      const send = (message: object) => {
        if (stdout.writable) {
          stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
        }
      };
      const turn: FakeTurn = {
        workspace: options.cwd,
        update: (update) => send({ method: "session/update", params: { sessionId: "s1", update } }),
        request: (method, params) => new Promise((resolve) => {
          const id = next++;
          waiting.set(id, resolve);
          send({ id, method, params });
        }),
        cancelled: cancelled.promise,
        isCancelled: () => isCancelled,
      };
      const results: Record<string, (params: unknown) => Promise<object>> = {
        initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
        "session/new": async () => ({ sessionId: "s1", models: { availableModels: (fake.models ?? ["gemini-4-neon-high"]).map((modelId) => ({ modelId })) } }),
        "session/set_mode": async () => ({}),
        "session/set_model": async () => ({}),
        "session/prompt": () => (fake.prompt ?? answered)(turn),
      };
      const lines = createInterface({ input: stdin });
      lines.on("line", (line) => {
        const message = Message.parse(JSON.parse(line));
        if (message.method === undefined) {
          waiting.get(Number(message.id))?.(message.error === undefined ? (message.result ?? null) : { error: message.error });
          return;
        }
        received.push({ method: message.method, params: message.params });
        if (message.method === "session/cancel") {
          isCancelled = true;
          cancelled.resolve();
          return;
        }
        const { id, method } = message;
        const error = fake.errors?.[method];
        const result = results[method];
        if (error !== undefined) {
          send({ id, error });
        } else if (result === undefined) {
          send({ id, error: { code: -32_601, message: `method not found: ${method}` } });
        } else {
          void result(message.params).then((value) => send({ id, result: value }));
        }
      });
      lines.on("close", () => {
        inputClosed += 1;
        if (fake.exitsOnClose !== false) {
          exit();
        }
      });
      return {
        stdin,
        stdout,
        exited: exited.promise,
        stderr: () => "",
        kill: () => {
          kills += 1;
          exit();
        },
      };
    },
  };
  return {
    effects,
    starts,
    /** The methods the client called or notified, in order. */
    methods: () => received.map(({ method }) => method),
    received,
    kills: () => kills,
    inputsClosed: () => inputClosed,
  };
}
