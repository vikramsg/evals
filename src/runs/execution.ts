/**
 * Execution of one trial: write the variant's planned fixture into a fresh session's workspace, run the task's prompt
 * and capture the outcome the task names. Nothing here knows how the outcome will be judged.
 */
import { writeFixture } from "../benchmark/fixture.ts";
import type { FixturePlan, Git } from "../benchmark/fixture.ts";
import { captureFiles } from "../harness/index.ts";
import type { SessionJob, SessionRunner } from "../harness/index.ts";
import type { Outcome, SessionReport, StopCondition, Trial, TrialExecution } from "../models.ts";

type CaptureSpec = Pick<TrialExecution, "outcome" | "simulationErrorPaths">;

/** The capture `runner` calls once a session of `trial` ends: the outcome `task` names, unless it holds the session's credential. */
function outcomeCapture(runner: SessionRunner, trial: Trial, task: CaptureSpec): (workspace: string, session: SessionReport) => Promise<Outcome> {
  return async (workspace, session) => {
    const credentialError: Outcome = { kind: "error", trialId: trial.id, error: "the outcome holds the session's credential", costUSD: session.costUSD };
    const simulationErrors = Object.entries(await captureFiles(workspace, task.simulationErrorPaths ?? [])).flatMap(([path, content]) => (content === null ? [] : [{ path, content }]));
    if (simulationErrors.length > 0) {
      // Check the whole file before shortening the quote.
      if (runner.containsCredential(simulationErrors)) {
        return credentialError;
      }
      const quoted = simulationErrors.map(({ path, content }) => `${path}: ${content.slice(0, 2000)}`);
      return { kind: "error", trialId: trial.id, error: `a stand-in met a command it does not simulate: ${quoted.join("\n")}`, costUSD: session.costUSD };
    }
    const outcome: Outcome = { kind: "captured", trialId: trial.id, files: await captureFiles(workspace, task.outcome.paths ?? []), session };
    return runner.containsCredential(outcome) || runner.containsCredential(JSON.stringify(outcome)) ? credentialError : outcome;
  };
}

/** `message`, or a note in its place when it holds the session's credential. */
function scrubCredential(runner: SessionRunner, message: string): string {
  return runner.containsCredential(message) ? "the session's error holds the session's credential" : message;
}

/** What a trial's sessions cost: a captured session's cost, or an error's cost, if it has one. */
export const outcomeCostUSD = (outcome: Outcome) => (outcome.kind === "captured" ? outcome.session.costUSD : (outcome.costUSD ?? 0));

/**
 * One trial's outcome, and whether it is a session its harness reported as failed, which a fresh session may not repeat.
 * A harness failure or an outcome that cannot be judged is not.
 */
export type TrialAttempt = { outcome: Outcome; retryable: boolean };

/**
 * Runs one trial of a task once. A harness or session failure becomes an `error` outcome, and so does a session after
 * which a simulation error file exists, because its stand-ins met a command they do not simulate, or whose outcome
 * holds the session's credential, which must reach neither the judge nor the run's files.
 */
export async function runTrial(
  { runner, git }: { runner: SessionRunner; git: Git },
  trial: Trial,
  task: Pick<TrialExecution, "prompt" | "outcome" | "seed" | "bin" | "simulationErrorPaths" | "standIns"> & {
    stopCondition: StopCondition;
    permissions: SessionJob["permissions"];
    plan: FixturePlan;
    upstream?: SessionJob["upstream"];
    timeoutMs: number;
  },
  signal: AbortSignal,
): Promise<TrialAttempt> {
  const job: SessionJob = {
    seed: task.seed ?? [],
    prompt: task.prompt,
    stopCondition: task.stopCondition,
    permissions: task.permissions,
    ...(task.bin !== undefined && { bin: task.bin }),
    ...(task.standIns !== undefined && { standIns: task.standIns }),
    prepare: (workspace) => writeFixture(git, task.plan, workspace),
    ...(task.upstream && { upstream: task.upstream }),
    timeoutMs: task.timeoutMs,
    signal,
  };
  // The harness's stderr and errors and the start of a report that is not JSON reach the message, and any can hold the credential.
  try {
    const ended = await runner.run(job, outcomeCapture(runner, trial, task));
    return ended.kind === "ok"
      ? { outcome: ended.value, retryable: false }
      : { outcome: { kind: "error", trialId: trial.id, error: scrubCredential(runner, ended.error), costUSD: ended.costUSD }, retryable: true };
  } catch (error) {
    return { outcome: { kind: "error", trialId: trial.id, error: scrubCredential(runner, error instanceof Error ? error.message : String(error)) }, retryable: false };
  }
}
