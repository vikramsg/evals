/**
 * Task sessions on the OpenCode harness: each runs the session runner inside the sandbox runtime with its provider's
 * credential, and the host reads the report it leaves behind.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { captureFiles, runSession } from "../environment.ts";
import type { HarnessAdapter, SessionJob, SessionRunner } from "../environment.ts";
import { parseJson } from "../json.ts";
import { SessionReport } from "../models.ts";
import type { Model, OpenCodeHarness, PermissionRule, SandboxEnvironment } from "../models.ts";
import { sessionPolicy } from "../sandbox.ts";
import type { openSandbox, Runtime, Sandbox, sessionRuntime } from "../sandbox.ts";
import type { RunModelAccess, SessionLaunch } from "./host.ts";
import type { SessionRequest } from "./schema.ts";

/** Opens the host OpenCode for a run's judge and optimizer calls to `model` and its sessions' sign-in on `sessionModel`. */
export type OpenRunAccess = (model: Model, sessionModel: Model) => Promise<RunModelAccess>;

/** The host effects OpenCode sessions use: the sandbox runtime and the runner's runtime paths. */
export type OpenCodeEffects = { openSandbox: typeof openSandbox; sessionRuntime: typeof sessionRuntime };

export type OpenCodeSessions = {
  launch: SessionLaunch;
  agent: string;
  permissions: Array<PermissionRule>;
  /** Caps the agent's model steps per prompt, so a looping session cannot run up cost without bound. */
  maxStepsPerSession: number;
  /** A sandbox opened for the launch's allowed hosts; the runner disposes it. */
  sandbox: Sandbox;
  runtime: Runtime;
  /** Directory that holds one fresh subdirectory per session, removed when the session ends. */
  sessionsRoot: string;
};

async function launchSession(sessions: OpenCodeSessions, job: SessionJob, environment: SandboxEnvironment): Promise<void> {
  const { launch, runtime } = sessions;
  const request: SessionRequest = {
    workspace: environment.workspace,
    state: environment.state,
    launch: launch.request(sessions.agent, sessions.maxStepsPerSession),
    agent: sessions.agent,
    permissions: sessions.permissions,
    seed: [...job.seed],
    prompt: job.prompt,
    stopCondition: job.stopCondition,
  };
  const requestPath = join(environment.state, "request.json");
  await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 });
  const home = environment.home;
  const run = await sessions.sandbox.run(
    sessionPolicy(environment, runtime, launch.allowedHosts, [...launch.extraReadPaths, ...(job.standIns ?? []).map((standIn) => standIn.module)]),
    {
      argv: [runtime.node, runtime.entrypoint, "internal", "session-runner", requestPath],
      env: {
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(home, ".local", "share"),
        XDG_STATE_HOME: join(home, ".local", "state"),
        XDG_CACHE_HOME: join(home, ".cache"),
        LANG: "en_US.UTF-8",
      },
      pathPrefix: [...(job.bin === undefined ? [] : [join(environment.workspace, job.bin)]), ...(environment.standIns === undefined ? [] : [environment.standIns])],
    },
    AbortSignal.any([job.signal, AbortSignal.timeout(job.timeoutMs)]),
  );
  if (run.exitCode !== 0) {
    throw new Error(`session runner exited with ${run.exitCode}: ${run.stderr.trim()}`);
  }
}

async function readSessionReport(state: string): Promise<SessionReport> {
  // The session can write its state directory, so read the report without following links.
  const reportText = (await captureFiles(state, ["report.json"]))["report.json"];
  if (reportText === undefined || reportText === null) {
    throw new Error("the session wrote no report");
  }
  return parseJson(reportText, SessionReport);
}

/** Runs each session as the OpenCode agent inside the sandbox. Disposing it closes the sandbox. */
export function openCodeSessionRunner(sessions: OpenCodeSessions): SessionRunner {
  const place = { sessionsRoot: sessions.sessionsRoot, node: sessions.runtime.node };
  return {
    run: (job, capture) => runSession(place, async (sessionJob, environment) => {
      await launchSession(sessions, sessionJob, environment);
      return readSessionReport(environment.state);
    }, job, capture),
    containsCredential: (value) => sessions.launch.containsCredential(value),
    [Symbol.asyncDispose]: () => sessions.sandbox[Symbol.asyncDispose](),
  };
}

/** The OpenCode harness: one OpenCode host serves judge calls and the session model's sign-in; sessions run in the sandbox. */
export function openCodeHarness(harness: OpenCodeHarness, openRunAccess: OpenRunAccess, effects: OpenCodeEffects): HarnessAdapter {
  return {
    // `claude-agent` sessions share one Claude subscription and its rate limits.
    defaultConcurrency: harness.model.providerID === "claude-agent" ? 2 : 3,
    supportsSeed: true,
    async open(model, resources) {
      const opened = resources.use(await openRunAccess(model, harness.model));
      return {
        model: opened.model,
        async openSessionRunner({ maxStepsPerSession, entrypoint, repository, runs, sessionsRoot, resources: owner }) {
          const runtime = await effects.sessionRuntime(entrypoint, repository, runs);
          // Disposing the runner closes the sandbox.
          const sandbox = await effects.openSandbox(opened.session.allowedHosts);
          return owner.use(openCodeSessionRunner({ launch: opened.session, agent: harness.agent, permissions: harness.permissions, maxStepsPerSession, sandbox, runtime, sessionsRoot }));
        },
      };
    },
  };
}
