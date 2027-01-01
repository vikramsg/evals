/**
 * Task sessions on the agy harness: one `agy acp` process per session on the host, its shell commands in agy's own
 * sandbox, driven over ACP on its stdio with the official ACP SDK. agy asks before each tool call outside the
 * workspace, and the session's permission policy answers. A turn is only ever stopped by ACP's `session/cancel`; the
 * process ends when its input closes.
 */
import { client, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import type {
  ClientConnection,
  ClientContext,
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from "@agentclientprotocol/sdk";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { addAbortListener } from "node:events";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { runSession } from "../environment.ts";
import type { HarnessAdapter, SessionJob, SessionRunner } from "../environment.ts";
import type { SingleModelAccess } from "../model-calls.ts";
import type { AgyHarness, AskedQuestion, Model, SandboxEnvironment, SessionEnd, SessionReport } from "../../models.ts";
import { runToStop } from "../session.ts";
import type { DrivenSession, Stop } from "../session.ts";
import { decidePermission, ruleEffect } from "./permissions.ts";
import type { PermissionScope } from "./permissions.ts";
import { AgyNewSession, AgyPromptResult, ElicitationForm } from "./schema.ts";
import { agentEvent, askedQuestions, callAfter, emptyTranscript, filesRead, recordDenied, recordText, recordToolCall, stepsTaken, toolCallPatch } from "./transcript.ts";
import type { ToolCallPatch, Transcript } from "./transcript.ts";

/** How every session starts agy: sandboxed commands, a worker process per session, stdio JSON-RPC and no telemetry. */
const agyArguments = ["acp", "--sandbox", "--process-per-session", "--stdio", "--disable-telemetry"];

/** A running agy process. `exited` resolves once it and its output have ended. */
type AgyProcess = { stdin: Writable; stdout: Readable; exited: Promise<void>; stderr(): string; kill(): void };

type StartAgy = (argv: ReadonlyArray<string>, options: { cwd: string; env: Record<string, string> }) => AgyProcess;

/** What agy sessions need from the host. */
export type AgyEffects = {
  start: StartAgy;
  /** The host environment, of which agy gets only {@link agyEnvironment}'s variables; the session's `bin` and stand-ins go first on its `PATH`. */
  env: NodeJS.ProcessEnv;
  /** agy's data directory, with its sign-in, which no session may touch. */
  dataDirectory: string;
  /** How long agy has to end a cancelled turn, and then to exit once its input closes. */
  graceMs: number;
};

type AgySessions = AgyEffects & {
  harness: AgyHarness;
  /** Caps the tool calls of a session, so a looping session cannot run without bound. */
  maxStepsPerSession: number;
  /** Directory that holds one fresh subdirectory per session, removed when the session ends. */
  sessionsRoot: string;
  /** The Node that runs stand-ins. */
  node: string;
};

/** Kills agy's process group, if agy started and the group is still running. */
function killAgyGroup(child: ChildProcess): void {
  // Without a PID agy never started; `process.kill(-0)` would signal evals's own process group.
  if (child.pid === undefined) {
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // The process group has already exited.
  }
}

/** Starts `agy` from the `PATH` in `env`, in its own process group so a last-resort kill reaches its workers. */
function startAgyProcess(argv: ReadonlyArray<string>, options: { cwd: string; env: Record<string, string> }): AgyProcess {
  const child = spawn("agy", argv, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-4000)));
  // A write after agy exited fails the request instead of crashing the run.
  child.stdin.on("error", () => {});
  const exited = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
    child.once("error", (error) => {
      stderr += error.message;
      resolve();
    });
  });
  return { stdin: child.stdin, stdout: child.stdout, exited, stderr: () => stderr, kill: () => killAgyGroup(child) };
}

/** Effects that start the user's `agy` with their sign-in. */
export function hostAgyEffects(env: NodeJS.ProcessEnv, home: string): AgyEffects {
  return { start: startAgyProcess, env, dataDirectory: join(home, ".gemini"), graceMs: 10_000 };
}

/**
 * The host variables agy starts with: its home, locale, paths and the desktop session it reaches a keyring through.
 * Nothing else, so shell secrets such as API tokens never reach agy or the commands it runs.
 */
const agyEnvironment = ["HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "DBUS_SESSION_BUS_ADDRESS", "GNOME_KEYRING_CONTROL"];

/** The environment of a session's agy: the allowed host variables, and `PATH` with the session's `bin` and stand-ins first. */
function sessionEnvironment(env: NodeJS.ProcessEnv, job: SessionJob, environment: SandboxEnvironment): Record<string, string> {
  const path = [job.bin === undefined ? undefined : join(environment.workspace, job.bin), environment.standIns, env.PATH];
  const allowed = agyEnvironment.flatMap((name): Array<[string, string]> => {
    const value = env[name];
    return value === undefined ? [] : [[name, value]];
  });
  return { ...Object.fromEntries(allowed), PATH: path.filter((entry) => entry !== undefined && entry !== "").join(":") };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Resolves after `ms` without holding the process open. */
const elapsed = (ms: number) => new Promise<void>((resolve) => {
  AbortSignal.timeout(ms).addEventListener("abort", () => resolve(), { once: true });
});

/** Rejects once `signal` aborts, whatever `work` does. */
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return Promise.race([work, new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("the session was stopped before its prompt")), { once: true });
  })]);
}

/** How a prompt turn ended: agy's result, or the error its request failed with. */
type TurnEnd = { kind: "result"; result: AgyPromptResult } | { kind: "error"; error: string };

/** Why the session cancelled a turn: the driver's interrupt for a stop, the step cap, or the session's deadline. */
type CancelReason = "interrupt" | "max-steps" | "deadline";

/**
 * Where the session's prompt turn is: not sent; running in the session agy opened; cancelled and waiting for agy to end
 * it; ended, by itself or after a cancel; or given up on when agy did not end a cancelled turn in time.
 */
type TurnState =
  | { kind: "idle" }
  | { kind: "running"; sessionId: string }
  | { kind: "cancelling"; sessionId: string; reason: CancelReason }
  | { kind: "ended"; end: TurnEnd; reason: "completed" | CancelReason }
  | { kind: "abandoned"; reason: CancelReason };
type EndedTurn = Extract<TurnState, { kind: "ended" }>;

type PendingQuestion = { questions: Array<AskedQuestion>; answer(response: CreateElicitationResponse): void };

/** One agy session's state, shared by agy's requests and notifications and the driver. */
type LiveSession = {
  readonly sessions: AgySessions;
  /** The session's permission rules, which decide what agy asks about. */
  readonly permissions: SessionJob["permissions"];
  readonly workspace: string;
  readonly scope: PermissionScope;
  turn: TurnState;
  transcript: Transcript;
  /** Questions the agent raised that nobody answered yet, oldest first. */
  questions: Array<PendingQuestion>;
  /** Resolves once the turn ends or is given up on. */
  readonly settled: PromiseWithResolvers<void>;
};

/** Whether agy's turn is in flight, running or cancelling, so it can still send updates and finish. */
const inFlight = (turn: TurnState): turn is Extract<TurnState, { kind: "running" | "cancelling" }> => turn.kind === "running" || turn.kind === "cancelling";

function answerQuestions(live: LiveSession): void {
  for (const question of live.questions.splice(0)) {
    question.answer({ action: "cancel" });
  }
}

/** Sends `session/cancel` for a running turn once, and gives up on it if agy does not end it within the grace period. */
function cancelTurn(live: LiveSession, agent: ClientContext, reason: CancelReason): void {
  if (live.turn.kind !== "running") {
    return;
  }
  const { sessionId } = live.turn;
  live.turn = { kind: "cancelling", sessionId, reason };
  agent.notify("session/cancel", { sessionId }).catch(() => {});
  answerQuestions(live);
  void elapsed(live.sessions.graceMs).then(() => {
    if (live.turn.kind === "cancelling") {
      live.turn = { kind: "abandoned", reason: live.turn.reason };
      live.settled.resolve();
    }
  });
}

function endTurn(live: LiveSession, end: TurnEnd): void {
  if (inFlight(live.turn)) {
    live.turn = { kind: "ended", end, reason: live.turn.kind === "cancelling" ? live.turn.reason : "completed" };
  }
  live.settled.resolve();
}

/** Records a tool call; past the step cap, each distinct call the session allowed counting once, the turn is cancelled. */
function recordCall(live: LiveSession, patch: ToolCallPatch, agent: ClientContext): void {
  live.transcript = recordToolCall(live.transcript, patch);
  if (stepsTaken(live.transcript) > live.sessions.maxStepsPerSession) {
    cancelTurn(live, agent, "max-steps");
  }
}

function onUpdate(live: LiveSession, notification: SessionNotification, agent: ClientContext): void {
  const { turn } = live;
  // Only the turn's own session speaks for this session.
  const event = inFlight(turn) && notification.sessionId === turn.sessionId ? agentEvent(notification.update) : undefined;
  if (event?.kind === "text") {
    live.transcript = recordText(live.transcript, event.text);
  } else if (event?.kind === "tool") {
    recordCall(live, event.patch, agent);
  }
}

const cancelled: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

/**
 * Answers a permission request of the running turn. Only an allowed call is recorded; a denied one, even if agy
 * announced it before asking, counts neither as a step nor as a read.
 */
async function onPermission(live: LiveSession, request: RequestPermissionRequest, agent: ClientContext): Promise<RequestPermissionResponse> {
  if (live.turn.kind !== "running") {
    return cancelled;
  }
  const patch = toolCallPatch(request.toolCall);
  const decision = await decidePermission(callAfter(live.transcript, patch), live.scope, live.permissions);
  if (live.turn.kind !== "running") {
    return cancelled;
  }
  if (decision.allow) {
    recordCall(live, patch, agent);
  } else {
    live.transcript = recordDenied(live.transcript, patch.id);
  }
  // Never an `allow_always` or `reject_always` option, which agy would remember beyond this session.
  const option = request.options.find((candidate) => candidate.kind === (decision.allow ? "allow_once" : "reject_once"));
  return option === undefined ? cancelled : { outcome: { outcome: "selected", optionId: option.optionId } };
}

/** Declines a question the rules deny or that is no form; holds any other unanswered until the turn is cancelled. */
function onElicitation(live: LiveSession, request: CreateElicitationRequest): Promise<CreateElicitationResponse> {
  const form = ElicitationForm.safeParse(request);
  if (!form.success || live.turn.kind !== "running" || ruleEffect(live.permissions, "question", ["*"]) === "deny") {
    return Promise.resolve({ action: "decline" });
  }
  const answer = Promise.withResolvers<CreateElicitationResponse>();
  live.questions.push({ questions: askedQuestions(form.data), answer: answer.resolve });
  return answer.promise;
}

function connectAgy(live: LiveSession, child: AgyProcess): ClientConnection {
  const app = client({ name: "evals" })
    .onNotification("session/update", ({ params, agent }) => onUpdate(live, params, agent))
    .onRequest("session/request_permission", ({ params, agent }) => onPermission(live, params, agent))
    .onRequest("elicitation/create", ({ params }) => onElicitation(live, params));
  return app.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
}

async function handshake(agent: ClientContext, harness: AgyHarness, workspace: string): Promise<string> {
  const initialized = await agent.request("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
  });
  if (initialized.protocolVersion !== PROTOCOL_VERSION) {
    throw new Error(`agy speaks ACP version ${initialized.protocolVersion}, not ${PROTOCOL_VERSION}`);
  }
  const created = AgyNewSession.parse(await agent.request("session/new", { cwd: workspace, mcpServers: [] }));
  const offered = created.models?.availableModels.map((model) => model.modelId);
  if (offered !== undefined && !offered.includes(harness.model)) {
    throw new Error(`agy offers no model ${harness.model}; it offers ${offered.join(", ")}`);
  }
  const { sessionId } = created;
  await agent.request("session/set_mode", { sessionId, modeId: "accept-edits" });
  // ACP v1 has no model selection; agy takes its model slug through this extension method.
  await agent.request("session/set_model", { sessionId, modelId: harness.model });
  return sessionId;
}

function startTurn(live: LiveSession, agent: ClientContext, sessionId: string, prompt: string): void {
  live.turn = { kind: "running", sessionId };
  agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] })
    .then((result) => AgyPromptResult.parse(result))
    .then(
      (result) => endTurn(live, { kind: "result", result }),
      (error: unknown) => endTurn(live, { kind: "error", error: error instanceof RequestError ? `session/prompt failed (${error.code}): ${error.message}` : message(error) }),
    );
}

function drivenSession(live: LiveSession, { agent, sessionId }: { agent: ClientContext; sessionId: string }, prompt: string, deadline: AbortSignal): DrivenSession {
  return {
    async prompt() {
      startTurn(live, agent, sessionId, prompt);
      if (deadline.aborted) {
        cancelTurn(live, agent, "deadline");
      }
    },
    idle: () => live.settled.promise,
    async interrupt() {
      if (!inFlight(live.turn)) {
        return false;
      }
      cancelTurn(live, agent, "interrupt");
      return true;
    },
    questions: async () => live.questions[0]?.questions ?? null,
  };
}

/** How the turn ended once the driver stopped it; a turn cancelled for the deadline, or one agy never ended, is a harness failure. */
function finishedTurn(live: LiveSession, job: SessionJob): EndedTurn {
  const { turn } = live;
  if ((turn.kind === "ended" || turn.kind === "abandoned") && turn.reason === "deadline") {
    throw new Error(job.signal.aborted ? "the session was stopped" : `the session timed out after ${job.timeoutMs / 1000}s`);
  }
  if (turn.kind !== "ended") {
    throw new Error(`agy did not end its cancelled turn within ${live.sessions.graceMs / 1000}s`);
  }
  return turn;
}

/** How the session ended: agy's error, the step cap, the stop the driver's interrupt made, or agy's own stop reason. */
function sessionEnd({ end, reason }: EndedTurn, stop: Stop | null, maxSteps: number): SessionEnd {
  if (end.kind === "error") {
    return { kind: "finished", outcome: "failed", error: end.error };
  }
  if (reason === "max-steps") {
    return { kind: "finished", outcome: "max-steps", error: `agy made more than ${maxSteps} tool calls` };
  }
  if (reason === "interrupt" && stop !== null && end.result.stopReason === "cancelled") {
    return stop;
  }
  return end.result.stopReason === "end_turn" ? { kind: "finished", outcome: "succeeded" } : { kind: "finished", outcome: end.result.stopReason };
}

function sessionReport(live: LiveSession, ended: EndedTurn, stop: Stop | null): SessionReport {
  const usage = ended.end.kind === "result" ? ended.end.result.usage : undefined;
  return {
    response: live.transcript.response,
    end: sessionEnd(ended, stop, live.sessions.maxStepsPerSession),
    models: [{ providerID: "agy", id: live.sessions.harness.model, variant: "default" }],
    filesRead: filesRead(live.transcript, live.workspace),
    costUSD: 0,
    tokens: { input: usage?.inputTokens ?? 0, output: usage?.outputTokens ?? 0, reasoning: usage?.thoughtTokens ?? 0 },
  };
}

/** Cancels a turn still running, closes agy's input, and kills agy only if it has not exited within the grace period. */
async function shutdown(live: LiveSession, connection: ClientConnection, child: AgyProcess): Promise<void> {
  if (inFlight(live.turn)) {
    cancelTurn(live, connection.agent, "interrupt");
    await live.settled.promise;
  }
  answerQuestions(live);
  connection.close();
  child.stdin.end();
  const exited = await Promise.race([child.exited.then(() => true), elapsed(live.sessions.graceMs).then(() => false)]);
  if (!exited) {
    child.kill();
    await child.exited;
  }
}

function liveSession(sessions: AgySessions, environment: SandboxEnvironment, permissions: SessionJob["permissions"]): LiveSession {
  const readOnly = [environment.upstream, environment.standIns].filter((directory) => directory !== undefined);
  return {
    sessions,
    permissions,
    workspace: environment.workspace,
    scope: { workspace: environment.workspace, readOnly, denied: [sessions.dataDirectory] },
    turn: { kind: "idle" },
    transcript: emptyTranscript,
    questions: [],
    settled: Promise.withResolvers<void>(),
  };
}

/** Runs one session's prompt in agy until its stop condition and reports it. */
async function driveAgy(sessions: AgySessions, job: SessionJob, environment: SandboxEnvironment): Promise<SessionReport> {
  const deadline = AbortSignal.any([job.signal, AbortSignal.timeout(job.timeoutMs)]);
  deadline.throwIfAborted();
  const child = sessions.start(agyArguments, { cwd: environment.workspace, env: sessionEnvironment(sessions.env, job, environment) });
  const live = liveSession(sessions, environment, job.permissions);
  const connection = connectAgy(live, child);
  try {
    const sessionId = await abortable(handshake(connection.agent, sessions.harness, environment.workspace), deadline);
    using _cancelOnDeadline = addAbortListener(deadline, () => cancelTurn(live, connection.agent, "deadline"));
    const stop = await runToStop(job.stopCondition, environment.workspace, drivenSession(live, { agent: connection.agent, sessionId }, job.prompt, deadline));
    return sessionReport(live, finishedTurn(live, job), stop);
  } catch (error) {
    const stderr = child.stderr().trim();
    throw new Error(`agy: ${message(error)}${stderr === "" ? "" : `; stderr: ${stderr}`}`, { cause: error });
  } finally {
    await shutdown(live, connection, child);
  }
}

/** Runs each session in its own agy process. agy signs in by itself, and evals holds no credential of it to look for. */
function agySessionRunner(sessions: AgySessions): SessionRunner {
  return {
    run: (job, capture) => runSession(sessions, (sessionJob, environment) => driveAgy(sessions, sessionJob, environment), job, capture),
    containsCredential: () => false,
    [Symbol.asyncDispose]: async () => {},
  };
}

/** The agy harness: judge calls on OpenCode alone; sessions in agy, which cannot continue a seeded conversation. */
export function agyHarness(harness: AgyHarness, openModelCaller: (model: Model) => Promise<SingleModelAccess>, effects: AgyEffects): HarnessAdapter {
  return {
    // agy sessions share one Google sign-in and its rate limits.
    defaultConcurrency: harness.concurrency ?? 3,
    supportsSeed: false,
    async open(model, resources) {
      const caller = resources.use(await openModelCaller(model));
      return {
        model: caller.call,
        async openSessionRunner({ maxStepsPerSession, sessionsRoot, resources: owner }) {
          return owner.use(agySessionRunner({ ...effects, harness, maxStepsPerSession, sessionsRoot, node: await realpath(process.execPath) }));
        },
      };
    },
  };
}
