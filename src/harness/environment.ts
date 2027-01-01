/**
 * The environment every task session shares, and running one session in it on the host side: a fresh directory tree
 * per session, the harness's session in it, and a plain-file capture afterwards. The host never runs git or any other
 * program in a directory a session has written to. It also holds the harness-neutral contract each harness implements:
 * `HarnessAdapter`, `RunModels` and `RunnerSetup`.
 */
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ModelCaller } from "./model-calls.ts";
import type { Model, PermissionRule, SandboxEnvironment, SeedTurn, SessionReport, StandIn, StopCondition } from "../models.ts";

export type SessionJob = {
  /** Earlier turns the session continues, imported before `prompt`. */
  seed: ReadonlyArray<SeedTurn>;
  prompt: string;
  stopCondition: StopCondition;
  /** What the agent may do, as OpenCode reads permission rules: the last rule matching an action and resource wins. */
  permissions: ReadonlyArray<PermissionRule>;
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
 * What one session came to: the capture of a session that ran to its end, or the reason and cost of a session that
 * its harness reported as not succeeding.
 */
export type SessionOutcome<T> = { kind: "ok"; value: T } | { kind: "failed"; error: string; costUSD: number };

/** Runs a run's task sessions on one harness. Dispose it once no session runs. */
export type SessionRunner = AsyncDisposable & {
  /**
   * Captures the workspace and report of one session before removing its directories. A session its harness reported
   * as not succeeding is `failed`; the harness failing to run or report the session, or the capture failing, throws.
   */
  run<T>(job: SessionJob, capture: (workspace: string, report: SessionReport) => Promise<T>): Promise<SessionOutcome<T>>;
  /** Whether `value` holds a credential the sessions sign in with, which must reach neither the judge nor the run's files. */
  containsCredential(value: unknown): boolean;
};

/** Where a run's session runner lives. */
type RunnerSetup = {
  maxStepsPerSession: number;
  entrypoint: string;
  repository: string;
  runs: string;
  sessionsRoot: string;
  /** Owns the runner, which is disposed with it. */
  resources: AsyncDisposableStack;
};

/** The run's judge and optimizer calls, and how to open its sessions' runner once the run's directories exist. */
type RunModels = { model: ModelCaller; openSessionRunner(setup: RunnerSetup): Promise<SessionRunner> };

/** What a run needs from the harness its task sessions run in. Each harness module builds its own. */
export type HarnessAdapter = {
  /** How many sessions run at once unless the run says otherwise. */
  defaultConcurrency: number;
  /** Whether sessions can continue a task's seeded conversation. */
  supportsSeed: boolean;
  /** Opens the judge and optimizer `model` on `resources`, and how to open the sessions' runner. */
  open(model: Model, resources: AsyncDisposableStack): Promise<RunModels>;
};

/** Where a runner's sessions live: `sessionsRoot` holds one fresh subdirectory per session; `node` runs stand-ins. */
export type SessionPlace = { sessionsRoot: string; node: string };

/** Runs one session of a harness in its prepared environment and returns its report. */
export type SessionDriver = (job: SessionJob, environment: SandboxEnvironment) => Promise<SessionReport>;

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

async function prepareSessionEnvironment(root: string, job: SessionJob, node: string): Promise<SandboxEnvironment> {
  const workspace = join(root, "workspace");
  // Written before the workspace, so a Node path no launcher can use fails the session before any fixture work.
  const standIns = await writeStandIns(root, job.standIns ?? [], node, workspace);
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

/** Runs one session with `drive` in a fresh directory under `place`, captures it and removes the directory. */
export async function runSession<T>(
  place: SessionPlace, drive: SessionDriver, job: SessionJob, capture: (workspace: string, report: SessionReport) => Promise<T>,
): Promise<SessionOutcome<T>> {
  const root = await mkdtemp(join(place.sessionsRoot, "session-"));
  try {
    const environment = await prepareSessionEnvironment(await realpath(root), job, place.node);
    const report = await drive(job, environment);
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
