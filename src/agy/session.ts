/**
 * Task sessions on the agy harness: one `agy acp` process per session on the host, under agy's own sandbox, driven
 * over ACP on its stdio. agy asks before each tool call outside the workspace, and the session's permission policy
 * answers. A turn is only ever stopped by ACP's `session/cancel`; the process ends when its input closes.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { runSession } from "../environment.ts";
import type { SessionJob, SessionRunner } from "../environment.ts";
import type { AgyHarness, AskedQuestion, SandboxEnvironment, SessionEnd, SessionReport } from "../models.ts";
import { runToStop, workspacePath } from "../session.ts";
import type { DrivenSession } from "../session.ts";
import { decidePermission, ruleEffect } from "./permissions.ts";
import type { PermissionScope } from "./permissions.ts";
import { connectRpc } from "./rpc.ts";
import type { RpcPeer } from "./rpc.ts";
import { Elicitation, InitializeResult, NewSessionResult, PromptResult, RequestPermission, SessionNotification, SessionUpdate } from "./schema.ts";
import type { ToolCallFields } from "./schema.ts";

/** How every session starts agy: sandboxed commands, a worker process per session, stdio JSON-RPC and no telemetry. */
export const agyArguments = ["acp", "--sandbox", "--process-per-session", "--stdio", "--disable-telemetry"];

/** A running agy process. `exited` resolves once it and its output have ended. */
export type AgyProcess = { stdin: Writable; stdout: Readable; exited: Promise<void>; stderr(): string; kill(): void };

export type StartAgy = (argv: ReadonlyArray<string>, options: { cwd: string; env: Record<string, string> }) => AgyProcess;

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

export type AgySessions = AgyEffects & {
  harness: AgyHarness;
  /** Caps the tool calls of a session, so a looping session cannot run without bound. */
  maxStepsPerSession: number;
  /** Directory that holds one fresh subdirectory per session, removed when the session ends. */
  sessionsRoot: string;
  /** The Node that runs stand-ins. */
  node: string;
};

/** Starts `agy` from the `PATH` in `env`, in its own process group so a last-resort kill reaches its workers. */
export function startAgyProcess(argv: ReadonlyArray<string>, options: { cwd: string; env: Record<string, string> }): AgyProcess {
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
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    exited,
    stderr: () => stderr,
    kill: () => {
      try {
        if (child.pid) {
          process.kill(-child.pid, "SIGKILL");
        }
      } catch {
        // The process group has already exited.
      }
    },
  };
}

/** Effects that start the user's `agy` with their environment and sign-in. */
export function hostAgyEffects(env: NodeJS.ProcessEnv, home: string): AgyEffects {
  return { start: startAgyProcess, env, dataDirectory: join(home, ".gemini"), graceMs: 10_000 };
}

/**
 * The host variables agy starts with: its home, locale, paths and the desktop session it reaches a keyring through.
 * Nothing else, so shell secrets such as API tokens never reach agy or the commands it runs.
 */
const agyEnvironment = ["HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "DBUS_SESSION_BUS_ADDRESS", "GNOME_KEYRING_CONTROL"];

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

/** The questions of an elicitation, one per form field, or its message alone when it has no fields. */
export function askedQuestions(elicitation: Elicitation): Array<AskedQuestion> {
  const fields = Object.entries(elicitation.requestedSchema?.properties ?? {});
  if (fields.length === 0) {
    return [{ header: "", question: elicitation.message, options: [], multiple: false, custom: true }];
  }
  return fields.map(([key, field]) => {
    const options = field.oneOf?.map((option) => ({ label: option.title ?? option.const, ...(option.description !== undefined && { description: option.description }) }))
      ?? field.enum?.map((label) => ({ label }))
      ?? field.items?.anyOf?.map((option) => ({ label: option.title ?? option.const }))
      ?? field.items?.enum?.map((label) => ({ label }))
      ?? [];
    return { header: field.title ?? key, question: field.description ?? elicitation.message, options, multiple: field.type === "array", custom: options.length === 0 };
  });
}

type TurnEnd = { kind: "result"; result: PromptResult } | { kind: "error"; error: string };

/** What a session has seen of its turn so far, from agy's updates and requests. */
function sessionState(sessions: AgySessions, workspace: string, cancel: () => void) {
  const calls = new Map<string, ToolCallFields>();
  const filesRead = new Set<string>();
  const state = { response: "", afterTool: false, overSteps: false };
  return {
    state,
    filesRead,
    /** Records a tool call or its update; each distinct call is one step. */
    toolCall(fields: ToolCallFields): ToolCallFields {
      const known = calls.get(fields.toolCallId);
      // An update repeats only what changed, so it does not erase what the call said before.
      const merged: ToolCallFields = {
        toolCallId: fields.toolCallId,
        title: fields.title ?? known?.title,
        kind: fields.kind ?? known?.kind,
        locations: fields.locations ?? known?.locations,
        rawInput: fields.rawInput ?? known?.rawInput,
      };
      calls.set(fields.toolCallId, merged);
      if (known === undefined) {
        state.afterTool = true;
        if (calls.size > sessions.maxStepsPerSession && !state.overSteps) {
          state.overSteps = true;
          cancel();
        }
      }
      if (merged.kind === "read") {
        for (const location of merged.locations ?? []) {
          filesRead.add(workspacePath(workspace, location.path));
        }
      }
      return merged;
    },
    /** Appends agent text; text after a tool call starts a new message, so the response is the last one. */
    text(text: string) {
      if (state.afterTool) {
        state.response = "";
        state.afterTool = false;
      }
      state.response += text;
    },
  };
}

async function handshake(peer: RpcPeer, sessions: AgySessions, workspace: string): Promise<string> {
  const initialized = await peer.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
  }, InitializeResult);
  if (initialized.protocolVersion !== 1) {
    throw new Error(`agy speaks ACP version ${initialized.protocolVersion}, not 1`);
  }
  const created = await peer.request("session/new", { cwd: workspace, mcpServers: [] }, NewSessionResult);
  const offered = created.models?.availableModels.map((model) => model.modelId);
  if (offered !== undefined && !offered.includes(sessions.harness.model)) {
    throw new Error(`agy offers no model ${sessions.harness.model}; it offers ${offered.join(", ")}`);
  }
  const { sessionId } = created;
  await peer.request("session/set_mode", { sessionId, modeId: "accept-edits" }, z.unknown());
  await peer.request("session/set_model", { sessionId, modelId: sessions.harness.model }, z.unknown());
  return sessionId;
}

function sessionEnd(ended: TurnEnd, overSteps: boolean, stop: Awaited<ReturnType<typeof runToStop>>, maxSteps: number): SessionEnd {
  if (ended.kind === "error") {
    return { kind: "finished", outcome: "failed", error: ended.error };
  }
  if (overSteps) {
    return { kind: "finished", outcome: "max-steps", error: `agy made more than ${maxSteps} tool calls` };
  }
  if (stop !== null && ended.result.stopReason === "cancelled") {
    return stop;
  }
  return ended.result.stopReason === "end_turn" ? { kind: "finished", outcome: "succeeded" } : { kind: "finished", outcome: ended.result.stopReason };
}

/** Runs one session's prompt in agy until its stop condition and reports it. */
async function driveAgy(sessions: AgySessions, job: SessionJob, environment: SandboxEnvironment): Promise<SessionReport> {
  const { workspace } = environment;
  const deadline = AbortSignal.any([job.signal, AbortSignal.timeout(job.timeoutMs)]);
  deadline.throwIfAborted();
  const path = [...(job.bin === undefined ? [] : [join(workspace, job.bin)]), ...(environment.standIns === undefined ? [] : [environment.standIns]), sessions.env.PATH ?? ""];
  const env = Object.fromEntries(agyEnvironment.flatMap((name) => {
    const value = sessions.env[name];
    return value === undefined ? [] : [[name, value]];
  }));
  const child = sessions.start(agyArguments, { cwd: workspace, env: { ...env, PATH: path.filter((entry) => entry !== "").join(":") } });
  const scope: PermissionScope = {
    workspace,
    readOnly: [environment.upstream, environment.standIns].filter((directory) => directory !== undefined),
    denied: [sessions.dataDirectory],
  };

  let sessionId: string | undefined;
  let inFlight = false;
  let cancelled = false;
  let abandoned = false;
  const settled = Promise.withResolvers<void>();
  const questions: Array<{ questions: Array<AskedQuestion>; answer(result: object): void }> = [];
  const answerQuestions = () => {
    for (const question of questions.splice(0)) {
      question.answer({ action: "cancel" });
    }
  };
  const cancel = () => {
    if (!inFlight || cancelled || sessionId === undefined) {
      return;
    }
    cancelled = true;
    peer.notify("session/cancel", { sessionId });
    answerQuestions();
    void elapsed(sessions.graceMs).then(() => {
      if (inFlight) {
        abandoned = true;
        settled.resolve();
      }
    });
  };
  const seen = sessionState(sessions, workspace, cancel);

  const peer = connectRpc(child.stdout, child.stdin, {
    notification(method, params) {
      const notification = method === "session/update" ? SessionNotification.safeParse(params) : undefined;
      if (!notification?.success || notification.data.sessionId !== sessionId) {
        return;
      }
      const update = SessionUpdate.safeParse(notification.data.update);
      if (!update.success) {
        return;
      }
      if (update.data.sessionUpdate === "agent_message_chunk") {
        if (update.data.content.type === "text" && update.data.content.text) {
          seen.text(update.data.content.text);
        }
      } else {
        seen.toolCall(update.data);
      }
    },
    request(method, params) {
      switch (method) {
        case "session/request_permission":
          return (async () => {
            const request = RequestPermission.parse(params);
            const call = seen.toolCall(request.toolCall);
            if (cancelled) {
              return { outcome: { outcome: "cancelled" } };
            }
            const decision = await decidePermission(
              { kind: call.kind ?? undefined, title: call.title ?? undefined, paths: (call.locations ?? []).map((location) => location.path), rawInput: call.rawInput },
              scope,
              sessions.harness.permissions,
            );
            // Never an `allow_always` or `reject_always` option, which agy would remember beyond this session.
            const option = request.options.find((candidate) => candidate.kind === (decision.allow ? "allow_once" : "reject_once"));
            return option === undefined ? { outcome: { outcome: "cancelled" } } : { outcome: { outcome: "selected", optionId: option.optionId } };
          })();
        case "elicitation/create": {
          const elicitation = Elicitation.parse(params);
          if (cancelled || ruleEffect(sessions.harness.permissions, "question", ["*"]) === "deny") {
            return Promise.resolve({ action: "decline" });
          }
          // Unanswered until the session is cancelled, as a question waits for its user.
          const answer = Promise.withResolvers<object>();
          questions.push({ questions: askedQuestions(elicitation), answer: answer.resolve });
          return answer.promise;
        }
        default:
          return undefined;
      }
    },
  });

  const onDeadline = () => cancel();
  let turn: Promise<TurnEnd> | undefined;
  try {
    sessionId = await abortable(handshake(peer, sessions, workspace), deadline);
    deadline.addEventListener("abort", onDeadline, { once: true });
    const driven: DrivenSession = {
      async prompt() {
        inFlight = true;
        turn = peer.request("session/prompt", { sessionId, prompt: [{ type: "text", text: job.prompt }] }, PromptResult).then(
          (result): TurnEnd => ({ kind: "result", result }),
          (error: unknown): TurnEnd => ({ kind: "error", error: message(error) }),
        );
        void turn.finally(() => {
          inFlight = false;
          settled.resolve();
        });
        if (deadline.aborted) {
          cancel();
        }
      },
      idle: () => settled.promise,
      interrupt: async () => {
        if (!inFlight) {
          return false;
        }
        cancel();
        return true;
      },
      questions: async () => questions[0]?.questions ?? null,
    };
    const stop = await runToStop(job.stopCondition, workspace, driven);
    if (deadline.aborted) {
      throw new Error(job.signal.aborted ? "the session was stopped" : `the session timed out after ${job.timeoutMs / 1000}s`);
    }
    if (abandoned || turn === undefined) {
      throw new Error(`agy did not end its cancelled turn within ${sessions.graceMs / 1000}s`);
    }
    const ended = await turn;
    const usage = ended.kind === "result" ? ended.result.usage : undefined;
    return {
      response: seen.state.response,
      end: sessionEnd(ended, seen.state.overSteps, stop, sessions.maxStepsPerSession),
      models: [{ providerID: "agy", id: sessions.harness.model, variant: "default" }],
      filesRead: [...seen.filesRead],
      costUSD: 0,
      tokens: { input: usage?.inputTokens ?? 0, output: usage?.outputTokens ?? 0, reasoning: usage?.thoughtTokens ?? 0 },
    };
  } catch (error) {
    const stderr = child.stderr().trim();
    throw new Error(`agy: ${message(error)}${stderr === "" ? "" : `; stderr: ${stderr}`}`, { cause: error });
  } finally {
    deadline.removeEventListener("abort", onDeadline);
    // A turn still running ends by cancel before agy's input closes; `settled` gives up after the grace period.
    if (inFlight) {
      cancel();
      await settled.promise;
    }
    answerQuestions();
    child.stdin.end();
    const exited = await Promise.race([child.exited.then(() => true), elapsed(sessions.graceMs).then(() => false)]);
    if (!exited) {
      child.kill();
      await child.exited;
    }
  }
}

/** Runs each session in its own agy process. agy signs in by itself, and evals holds no credential of it to look for. */
export function agySessionRunner(sessions: AgySessions): SessionRunner {
  return {
    run: (job, capture) => runSession(sessions, (sessionJob, environment) => driveAgy(sessions, sessionJob, environment), job, capture),
    containsCredential: () => false,
    [Symbol.asyncDispose]: async () => {},
  };
}
