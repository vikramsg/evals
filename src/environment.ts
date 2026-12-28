/**
 * The environment every task session shares, and running one session in it on the host side: a fresh
 * directory tree per session, the session runner inside the sandbox with its provider's credential, and a plain-file
 * capture afterwards. The host never runs git or any other program in a directory a session has written to.
 */
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SessionReport } from "./models.ts";
import type { PermissionRule, SandboxEnvironment, SeedTurn, StandIn, StopCondition } from "./models.ts";
import type { SessionLaunchRequest, SessionRequest } from "./opencode/schema.ts";
import { sessionPolicy } from "./sandbox.ts";
import type { Runtime, Sandbox } from "./sandbox.ts";

export type SessionLaunch = {
  allowedHosts: ReadonlyArray<string>;
  extraReadPaths: ReadonlyArray<string>;
  containsCredential(value: unknown): boolean;
  request(agent: string, maxSteps: number): SessionLaunchRequest;
};

export type SessionHost = {
  launch: SessionLaunch;
  /** Caps the harness agent's model steps per prompt, so a looping session cannot run up cost without bound. */
  maxStepsPerSession: number;
  /** A sandbox opened for the launch's allowed hosts. */
  sandbox: Sandbox;
  runtime: Runtime;
  /** Directory that holds one fresh subdirectory per session, removed when the session ends. */
  sessionsRoot: string;
};

export type SessionJob = {
  agent: string;
  permissions: Array<PermissionRule>;
  /** Earlier turns the session continues, imported before `prompt`. */
  seed: ReadonlyArray<SeedTurn>;
  prompt: string;
  stopCondition: StopCondition;
  /** A workspace directory put first on the session's `PATH`. */
  bin?: string;
  /** Stand-in commands on the session's `PATH` after `bin`, whose launchers the session can read but not write. */
  standIns?: ReadonlyArray<StandIn>;
  /** Fills the empty workspace before the session starts. */
  prepare(workspace: string): Promise<void>;
  /**
   * Fills the empty `upstream` directory beside the workspace before the session starts. The session can read it but
   * not write it. Absent, the session has no such directory.
   */
  upstream?: (directory: string) => Promise<void>;
  /** Bounds the whole session, so a stuck model or tool cannot hold the run. */
  timeoutMs: number;
  signal: AbortSignal;
};

/**
 * The executable that runs `standIn` as `name`. The kernel takes the first line up to its first whitespace as the
 * interpreter, and reads at most 255 bytes of it on Linux, so a Node path that does not fit is refused.
 * `import().then()` parses as either module format, so Node needs no package.json beside the launcher.
 */
function standInLauncher(node: string, standIn: StandIn, workspace: string): string {
  const shebang = `#!${node}`;
  if (/\s/.test(node) || Buffer.byteLength(shebang) > 255) {
    throw new Error(`stand-in commands need a Node path without whitespace whose #! line fits in 255 bytes, not ${node}`);
  }
  const main = `(standIn) => standIn.main(${JSON.stringify(standIn.config)}, ${JSON.stringify(workspace)})`;
  return `${shebang}\nimport(${JSON.stringify(pathToFileURL(standIn.module).href)}).then(${main});\n`;
}

/** Writes a launcher per stand-in into a new `<root>/stand-ins` and returns it; returns undefined when there are none. */
async function writeStandIns(root: string, standIns: ReadonlyArray<StandIn>, node: string, workspace: string): Promise<string | undefined> {
  if (standIns.length === 0) {
    return undefined;
  }
  const directory = join(root, "stand-ins");
  await mkdir(directory);
  for (const standIn of standIns) {
    const launcher = join(directory, standIn.name);
    await writeFile(launcher, standInLauncher(node, standIn, workspace));
    await chmod(launcher, 0o755);
  }
  return directory;
}

async function prepareSessionEnvironment(root: string, job: SessionJob, runtime: Runtime): Promise<SandboxEnvironment> {
  const workspace = join(root, "workspace");
  // Written before the workspace, so a Node path no launcher can use fails the session before any fixture work.
  const standIns = await writeStandIns(root, job.standIns ?? [], runtime.node, workspace);
  const environment: SandboxEnvironment = {
    root,
    workspace,
    home: join(root, "home"),
    state: join(root, "state"),
    ...(job.upstream && { upstream: join(root, "upstream") }),
    ...(standIns !== undefined && { standIns }),
  };
  for (const dir of [environment.workspace, environment.home, environment.state]) {
    await mkdir(dir);
  }
  await job.prepare(environment.workspace);
  if (job.upstream && environment.upstream) {
    // The sandbox policy lets the session read it but not write it.
    await mkdir(environment.upstream);
    await job.upstream(environment.upstream);
  }
  return environment;
}

async function launchSession(host: SessionHost, job: SessionJob, environment: SandboxEnvironment): Promise<void> {
  const { launch, runtime } = host;
  const request: SessionRequest = {
    workspace: environment.workspace,
    state: environment.state,
    launch: launch.request(job.agent, host.maxStepsPerSession),
    agent: job.agent,
    permissions: job.permissions,
    seed: [...job.seed],
    prompt: job.prompt,
    stopCondition: job.stopCondition,
  };
  const requestPath = join(environment.state, "request.json");
  await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 });
  const home = environment.home;
  const run = await host.sandbox.run(
    sessionPolicy(environment, runtime, launch.allowedHosts, [...launch.extraReadPaths, ...(job.standIns ?? []).map((standIn) => standIn.module)]),
    [runtime.node, runtime.entrypoint, "internal", "session-runner", requestPath],
    {
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      XDG_STATE_HOME: join(home, ".local", "state"),
      XDG_CACHE_HOME: join(home, ".cache"),
      LANG: "en_US.UTF-8",
    },
    AbortSignal.any([job.signal, AbortSignal.timeout(job.timeoutMs)]),
    [...(job.bin === undefined ? [] : [join(environment.workspace, job.bin)]), ...(environment.standIns === undefined ? [] : [environment.standIns])],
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
  return SessionReport.parse(JSON.parse(reportText));
}

/**
 * What one session came to: the capture of a session that ran to its end, or the reason and cost of a session that
 * OpenCode reported as not succeeding.
 */
export type SessionOutcome<T> = { kind: "ok"; value: T } | { kind: "failed"; error: string; costUSD: number };

/**
 * Captures the workspace and report of one session before removing its directories. A session OpenCode reported as
 * not succeeding is `failed`; the harness failing to run or report the session, or the capture failing, throws.
 */
export async function runSession<T>(host: SessionHost, job: SessionJob, capture: (workspace: string, report: SessionReport) => Promise<T>): Promise<SessionOutcome<T>> {
  const root = await mkdtemp(join(host.sessionsRoot, "session-"));
  try {
    const environment = await prepareSessionEnvironment(await realpath(root), job, host.runtime);
    await launchSession(host, job, environment);
    const report = await readSessionReport(environment.state);
    if (report.end.kind === "finished" && report.end.outcome !== "succeeded") {
      const error = report.end.error ? `session ended ${report.end.outcome}: ${report.end.error}` : `session ended ${report.end.outcome}`;
      return { kind: "failed", error, costUSD: report.costUSD };
    }
    return { kind: "ok", value: await capture(environment.workspace, report) };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * Reads the named files under `workspace`: content, or null when the file is gone. Fails on a symlink anywhere on the
 * path, so a session cannot make the host read a file outside its workspace.
 */
export async function captureFiles(workspace: string, paths: ReadonlyArray<string>): Promise<Record<string, string | null>> {
  const files: Record<string, string | null> = {};
  for (const path of paths) {
    const segments = path.split("/");
    let current = workspace;
    let missing = false;
    for (const [index, segment] of segments.entries()) {
      current = join(current, segment);
      // Only a path that does not exist is missing; any other failure, such as a denied read, is an error.
      const stat = await lstat(current).catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          return undefined;
        }
        throw error;
      });
      if (!stat) {
        missing = true;
        break;
      }
      const last = index === segments.length - 1;
      if (stat.isSymbolicLink() || (last ? !stat.isFile() : !stat.isDirectory())) {
        throw new Error(`${path} is not a regular file inside the workspace`);
      }
    }
    if (missing) {
      files[path] = null;
      continue;
    }
    // O_NOFOLLOW: a file swapped for a symlink after the check above is refused, not followed.
    const handle = await open(current, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      files[path] = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  }
  return files;
}
