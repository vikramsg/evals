/**
 * The one way into the harnesses: task sessions on OpenCode or agy, and the host OpenCode that answers judge and
 * optimizer calls. Each harness module loads only when used, so the sandboxed session runner, which may read only its
 * own modules, enters through here too; the helpers re-exported here load with it.
 */
import type { HarnessProfile, Model } from "../models.ts";
import type { AgyEffects } from "./agy/session.ts";
import type { HarnessAdapter } from "./environment.ts";
import type { SingleModelAccess } from "./model-calls.ts";
import type { OpenCodeEffects, OpenRunAccess } from "./opencode/session.ts";

export { captureFiles } from "./environment.ts";
export type { HarnessAdapter, SessionJob, SessionRunner } from "./environment.ts";
export { jsonReplyInstruction, unfence } from "./model-calls.ts";
export type { ModelCaller, SingleModelAccess } from "./model-calls.ts";

/** Opens the run's judge and optimizer model, with the sign-in of an OpenCode harness's session model when it has one. */
export type RunAccess = {
  /** One OpenCode host for judge and optimizer calls to `model` and for OpenCode sessions on `sessionModel`. */
  openRunAccess: OpenRunAccess;
  /** Judge and optimizer calls to `model` alone, for a harness that signs in by itself. */
  openModelCaller: (model: Model) => Promise<SingleModelAccess>;
};

/** The host effects a harness's sessions may use. */
export type SessionEffects = OpenCodeEffects & { agy: AgyEffects };

/** The adapter of the harness profile a run uses, opening its model through `access`. */
export async function harnessAdapter(harness: HarnessProfile, access: RunAccess, effects: SessionEffects): Promise<HarnessAdapter> {
  switch (harness.kind) {
    case "opencode": {
      const { openCodeHarness } = await import("./opencode/session.ts");
      return openCodeHarness(harness, access.openRunAccess, effects);
    }
    case "agy": {
      const { agyHarness } = await import("./agy/session.ts");
      return agyHarness(harness, access.openModelCaller, effects.agy);
    }
    default:
      return harness satisfies never;
  }
}

/** The sandbox runtime and agy, as sessions on this host use them, with `env` as the host environment. */
export async function hostSessionEffects(env: NodeJS.ProcessEnv, home: string): Promise<SessionEffects> {
  const [{ openSandbox, sessionRuntime }, { hostAgyEffects }] = await Promise.all([import("./sandbox.ts"), import("./agy/session.ts")]);
  return { openSandbox, sessionRuntime, agy: hostAgyEffects(env, home) };
}

/** The host OpenCode on the user's global config. */
async function userHost(env: NodeJS.ProcessEnv, home: string) {
  const host = await import("./opencode/host.ts");
  return { host, effects: host.userHostEffects(env, await host.userConfigFile(env, home)) };
}

/** Opens the user's OpenCode for calls to one model, reading its config only when called. */
export function userModelCaller(env: NodeJS.ProcessEnv, home: string): (model: Model) => Promise<SingleModelAccess> {
  return async (model) => {
    const { host, effects } = await userHost(env, home);
    return host.openModelCaller(model, effects);
  };
}

/**
 * Opens the user's OpenCode for a run: its judge and optimizer calls and any OpenCode sessions' sign-in. Takes the
 * credential overrides out of `env` first, so no program started afterwards, agy included, inherits them.
 */
export async function userRunAccess(env: NodeJS.ProcessEnv, home: string): Promise<RunAccess> {
  const credentials = await import("./credentials.ts");
  const overrides = credentials.takeCredentialOverrides(env);
  const resolveCredential = credentials.credentialResolver(overrides, credentials.hostCredentialSources(env, process.platform, home));
  const { host, effects } = await userHost(env, home);
  return {
    openRunAccess: (model, sessionModel) => host.openRunAccess(model, sessionModel, { ...effects, resolveCredential, executable: host.claudeCodeExecutable }),
    openModelCaller: (model) => host.openModelCaller(model, effects),
  };
}

/** Runs the OpenCode session the request file at `requestPath` describes, inside the sandbox, in a process with `env`. */
export async function runSessionRequest(requestPath: string, env: NodeJS.ProcessEnv): Promise<void> {
  const { runSessionFile } = await import("./opencode/runner.ts");
  await runSessionFile(requestPath, env);
}
