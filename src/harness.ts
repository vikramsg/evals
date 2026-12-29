/**
 * What a run needs from the harness its task sessions run in. Each harness module owns its adapter; a run looks it up
 * once by the harness's kind.
 */
import { agyHarness } from "./agy/session.ts";
import type { AgyEffects } from "./agy/session.ts";
import type { SessionRunner } from "./environment.ts";
import type { ExecutionHarness, Model } from "./models.ts";
import type { ModelCaller, RunModelAccess, SingleModelAccess } from "./opencode/host.ts";
import { openCodeHarness } from "./opencode/session.ts";
import type { openSandbox, sessionRuntime } from "./sandbox.ts";

/** Opens the run's judge and optimizer model, with the sign-in of an OpenCode harness's session model when it has one. */
export type RunAccess = {
  /** One OpenCode host for judge and optimizer calls to `model` and for OpenCode sessions on `sessionModel`. */
  openRunAccess(model: Model, sessionModel: Model): Promise<RunModelAccess>;
  /** Judge and optimizer calls to `model` alone, for a harness that signs in by itself. */
  openModelCaller(model: Model): Promise<SingleModelAccess>;
};

/** The host effects a harness's sessions may use. */
export type SessionEffects = { openSandbox: typeof openSandbox; sessionRuntime: typeof sessionRuntime; agy: AgyEffects };

/** Where a run's session runner lives, and what it may use. */
export type RunnerSetup = {
  maxStepsPerSession: number;
  entrypoint: string;
  repository: string;
  runs: string;
  sessionsRoot: string;
  /** Owns the runner, which is disposed with it. */
  resources: AsyncDisposableStack;
  effects: SessionEffects;
};

/** The run's judge and optimizer calls, and how to open its sessions' runner once the run's directories exist. */
export type RunModels = { model: ModelCaller; openSessionRunner(setup: RunnerSetup): Promise<SessionRunner> };

export type HarnessAdapter = {
  /** How many sessions run at once unless the run says otherwise. */
  defaultConcurrency: number;
  /** Whether sessions can continue a task's seeded conversation. */
  supportsSeed: boolean;
  /** Opens the judge and optimizer `model` on `resources`, and how to open the sessions' runner. */
  open(model: Model, access: RunAccess, resources: AsyncDisposableStack): Promise<RunModels>;
};

/** The adapter of the harness a definition names. */
export function harnessAdapter(harness: ExecutionHarness): HarnessAdapter {
  switch (harness.kind) {
    case "opencode":
      return openCodeHarness(harness);
    case "agy":
      return agyHarness(harness);
    default:
      return harness satisfies never;
  }
}
