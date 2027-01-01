import { PassThrough, Readable, Writable } from "node:stream";
import { agent, ndJsonStream, RequestError } from "@agentclientprotocol/sdk";
import type { AgentContext, SessionUpdate } from "@agentclientprotocol/sdk";
import type { AgyEffects } from "../../../src/harness/agy/session.ts";

/** What a fake agy's prompt turn can do while it runs. */
type FakeTurn = {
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

type StartAgy = AgyEffects["start"];
type AgyProcess = ReturnType<StartAgy>;

const answered = async (turn: FakeTurn) => {
  await turn.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
  return { stopReason: "end_turn" as const, usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 2 } };
};

/** What a fake agy records across its starts: each start, each request and notification, each kill and each closed input. */
type FakeAgyRecord = {
  starts: Array<{ argv: ReadonlyArray<string>; cwd: string; env: Record<string, string> }>;
  received: Array<{ method: string; params: unknown }>;
  kills: number;
  inputsClosed: number;
};

/** Whether the client has cancelled the turn, and a promise that resolves when it does. */
type Cancellation = { cancelled: PromiseWithResolvers<void>; isCancelled: boolean };

/** Records a call, and fails it with the error the fake has for its method. */
function receive(fake: FakeAgy, record: FakeAgyRecord, method: string, params: unknown): void {
  record.received.push({ method, params });
  const error = fake.errors?.[method];
  if (error !== undefined) {
    throw new RequestError(error.code, error.message);
  }
}

/** Ends agy's output and marks it exited. */
function exit(stdout: PassThrough, exited: PromiseWithResolvers<void>): void {
  stdout.end();
  exited.resolve();
}

/** The ACP agent of one fake agy process in `workspace`, answering as `fake` says and recording each call. */
function fakeAgent(fake: FakeAgy, record: FakeAgyRecord, workspace: string, cancellation: Cancellation) {
  // Built apart from the return, so agy's fields beyond ACP v1 pass the SDK's result types.
  const created = { sessionId: "s1", models: { availableModels: (fake.models ?? ["gemini-4-neon-high"]).map((modelId) => ({ modelId })) } };
  return agent({ name: "fake-agy" })
    .onRequest("initialize", ({ params }) => (receive(fake, record, "initialize", params), { protocolVersion: 1, agentCapabilities: {} }))
    .onRequest("session/new", ({ params }) => (receive(fake, record, "session/new", params), created))
    .onRequest("session/set_mode", ({ params }) => (receive(fake, record, "session/set_mode", params), {}))
    .onRequest("session/set_model", (params: unknown) => params, ({ params }) => (receive(fake, record, "session/set_model", params), {}))
    .onRequest("session/prompt", ({ params, client }) => {
      receive(fake, record, "session/prompt", params);
      const turn: FakeTurn = {
        workspace,
        update: (update) => client.notify("session/update", { sessionId: "s1", update }),
        request: client.request.bind(client),
        cancelled: cancellation.cancelled.promise,
        isCancelled: () => cancellation.isCancelled,
      };
      return (fake.prompt ?? answered)(turn);
    })
    .onNotification("session/cancel", ({ params }) => {
      record.received.push({ method: "session/cancel", params });
      cancellation.isCancelled = true;
      cancellation.cancelled.resolve();
    });
}

/** Starts one fake agy process over a pair of in-memory streams. */
function startFakeAgy(fake: FakeAgy, record: FakeAgyRecord, argv: ReadonlyArray<string>, options: Parameters<StartAgy>[1]): AgyProcess {
  record.starts.push({ argv, ...options });
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const exited = Promise.withResolvers<void>();
  const cancellation: Cancellation = { cancelled: Promise.withResolvers<void>(), isCancelled: false };
  const connection = fakeAgent(fake, record, options.cwd, cancellation).connect(ndJsonStream(Writable.toWeb(stdout), Readable.toWeb(stdin)));
  void connection.closed.then(() => {
    record.inputsClosed += 1;
    if (fake.exitsOnClose !== false) {
      exit(stdout, exited);
    }
  });
  return {
    stdin,
    stdout,
    exited: exited.promise,
    stderr: () => "",
    kill: () => {
      record.kills += 1;
      exit(stdout, exited);
    },
  };
}

/**
 * agy as an in-process ACP agent on the SDK's server side, over a pair of in-memory streams, recording each start,
 * each request and notification the client sends, and each kill.
 */
export function fakeAgy(fake: FakeAgy = {}, overrides: Partial<AgyEffects> = {}) {
  const record: FakeAgyRecord = { starts: [], received: [], kills: 0, inputsClosed: 0 };
  const effects: AgyEffects = {
    env: { PATH: "/usr/bin:/bin", HOME: "/home/user" },
    dataDirectory: "/home/user/.gemini",
    graceMs: 200,
    ...overrides,
    start: (argv, options) => startFakeAgy(fake, record, argv, options),
  };
  return {
    effects,
    starts: record.starts,
    /** The methods the client called or notified, in order. */
    methods: () => record.received.map(({ method }) => method),
    received: record.received,
    kills: () => record.kills,
    inputsClosed: () => record.inputsClosed,
  };
}
