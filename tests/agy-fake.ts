import { PassThrough, Readable, Writable } from "node:stream";
import { agent, ndJsonStream, RequestError } from "@agentclientprotocol/sdk";
import type { AgentContext, SessionUpdate } from "@agentclientprotocol/sdk";
import type { AgyEffects } from "../src/agy/session.ts";

/** What a fake agy's prompt turn can do while it runs. */
export type FakeTurn = {
  /** The session's working directory. */
  workspace: string;
  /** Sends a `session/update` notification with `update`. */
  update(update: SessionUpdate): Promise<void>;
  /** Calls a client method, such as `session/request_permission`, and resolves with its result. */
  request: AgentContext["request"];
  /** Resolves once the client sends `session/cancel`. */
  cancelled: Promise<void>;
  /** Whether the client has sent `session/cancel`. */
  isCancelled(): boolean;
};

export type FakeAgy = {
  /** The models `session/new` offers. */
  models?: ReadonlyArray<string>;
  /** Runs the prompt turn and returns its result; defaults to answering "Done." with usage. */
  prompt?: (turn: FakeTurn) => Promise<{ stopReason: "end_turn" | "cancelled"; usage?: object }>;
  /** An error response per method, instead of its result. */
  errors?: Record<string, { code: number; message: string }>;
  /** Whether agy exits once its input closes; a hung agy only stops when killed. */
  exitsOnClose?: boolean;
};

const answered = async (turn: FakeTurn) => {
  await turn.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
  return { stopReason: "end_turn" as const, usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 2 } };
};

/**
 * agy as an in-process ACP agent on the SDK's server side, over a pair of in-memory streams, recording each start,
 * each request and notification the client sends, and each kill.
 */
export function fakeAgy(fake: FakeAgy = {}, overrides: Partial<AgyEffects> = {}) {
  const starts: Array<{ argv: ReadonlyArray<string>; cwd: string; env: Record<string, string> }> = [];
  const received: Array<{ method: string; params: unknown }> = [];
  let kills = 0;
  let inputsClosed = 0;
  /** Records a call, and fails it with the error the fake has for its method. */
  const receive = (method: string, params: unknown) => {
    received.push({ method, params });
    const error = fake.errors?.[method];
    if (error !== undefined) {
      throw new RequestError(error.code, error.message);
    }
  };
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
      // Built apart from the return, so agy's fields beyond ACP v1 pass the SDK's result types.
      const created = { sessionId: "s1", models: { availableModels: (fake.models ?? ["gemini-4-neon-high"]).map((modelId) => ({ modelId })) } };
      const app = agent({ name: "fake-agy" })
        .onRequest("initialize", ({ params }) => (receive("initialize", params), { protocolVersion: 1, agentCapabilities: {} }))
        .onRequest("session/new", ({ params }) => (receive("session/new", params), created))
        .onRequest("session/set_mode", ({ params }) => (receive("session/set_mode", params), {}))
        .onRequest("session/set_model", (params: unknown) => params, ({ params }) => (receive("session/set_model", params), {}))
        .onRequest("session/prompt", ({ params, client }) => {
          receive("session/prompt", params);
          const turn: FakeTurn = {
            workspace: options.cwd,
            update: (update) => client.notify("session/update", { sessionId: "s1", update }),
            request: client.request.bind(client),
            cancelled: cancelled.promise,
            isCancelled: () => isCancelled,
          };
          return (fake.prompt ?? answered)(turn);
        })
        .onNotification("session/cancel", ({ params }) => {
          received.push({ method: "session/cancel", params });
          isCancelled = true;
          cancelled.resolve();
        });
      const connection = app.connect(ndJsonStream(Writable.toWeb(stdout), Readable.toWeb(stdin)));
      void connection.closed.then(() => {
        inputsClosed += 1;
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
    inputsClosed: () => inputsClosed,
  };
}
