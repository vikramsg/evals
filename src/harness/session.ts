/**
 * Driving one task session to its stop condition, whichever harness runs it. The OpenCode runner loads this inside the
 * sandbox, so it imports nothing but Node and types.
 */
import { lstat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { AskedQuestion, SessionEnd, StopCondition } from "../models.ts";

/** How the runner's interrupt ended a session: for its stop file, or at the agent's first question. */
export type Stop = Extract<SessionEnd, { kind: "stopped" | "asked" }>;

/** One running session, as {@link runToStop} drives it. */
export type DrivenSession = {
  /** Sends the task's prompt. */
  prompt(): Promise<void>;
  /** Resolves when the session goes idle. */
  idle(): Promise<void>;
  /** Interrupts the session's run; false when there was nothing to interrupt. */
  interrupt(): Promise<boolean>;
  /** The questions of the first question the agent raised and nobody answered, or null when there is none. */
  questions(): Promise<Array<AskedQuestion> | null>;
};

const exists = (path: string) => lstat(path).then(() => true, () => false);
const isFile = (path: string) => lstat(path).then((stat) => stat.isFile(), () => false);

/**
 * Resolves with what `check` finds, checking every quarter second, so a stop lags what it waits for by about that. Never
 * resolves once `signal` aborts.
 */
async function found<T>(check: () => Promise<T | null>, signal: AbortSignal): Promise<T> {
  while (!signal.aborted) {
    const result = await check();
    if (result !== null) {
      return result;
    }
    await sleep(250, undefined, { signal }).catch(() => {});
  }
  return new Promise<never>(() => {});
}

async function stopWatcher(stop: Exclude<StopCondition, { kind: "completion" }>, workspace: string, session: DrivenSession): Promise<() => Promise<Stop | null>> {
  if (stop.kind === "file-created") {
    const path = join(workspace, stop.path);
    if (await exists(path)) {
      throw new Error(`the stop file ${stop.path} exists before the session started`);
    }
    return async () => ((await isFile(path)) ? { kind: "stopped", path: stop.path } : null);
  }
  return async () => {
    const questions = await session.questions();
    return questions && { kind: "asked", questions };
  };
}

/**
 * Runs the session's prompt until it stops. Returns how the runner's interrupt ended the run: for the stop file once it
 * is a regular file, whose content is not frozen when it appears, or at the first question the agent raised.
 * Returns null when the session went idle by itself, even if the stop file or a question appeared meanwhile, and when
 * the interrupt found nothing to end. Nothing may exist at the stop path before the prompt; the condition is watched
 * from before the prompt is sent, so a file the first tool call writes counts. A question waits for an answer, so the
 * agent cannot move on before the check sees it.
 */
export async function runToStop(stopCondition: StopCondition, workspace: string, session: DrivenSession): Promise<Stop | null> {
  if (stopCondition.kind === "completion") {
    await session.prompt();
    await session.idle();
    return null;
  }
  const check = await stopWatcher(stopCondition, workspace, session);
  const watching = new AbortController();
  try {
    const stop = found(check, watching.signal);
    // A failed check while the prompt is still being sent is raised by the race below, not reported as unhandled.
    stop.catch(() => {});
    await session.prompt();
    const idle = session.idle();
    const first = await Promise.race([idle.then(() => null), stop]);
    if (first === null) {
      return null;
    }
    const interrupted = await session.interrupt();
    await idle;
    return interrupted ? first : null;
  } finally {
    watching.abort();
  }
}

/** A path a tool was given, relative or absolute, as a path relative to `workspace`; one outside it starts with `..`. */
export function workspacePath(workspace: string, path: string): string {
  return relative(workspace, resolve(workspace, path));
}
