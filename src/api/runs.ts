/** Routes that start, resume and inspect runs. */
import { resolve } from "node:path";
import { z } from "zod";
import { resolveHarness, resolveJudge, resolveRunsDir } from "../config.ts";
import { CompareBody, PilotBody, ResumeBody, RunId, RunOutput, RunRecord, RunResult, RunSummary, SearchBody, SearchCandidate, TaskId, TrialState } from "../models.ts";
import type { CandidateInput, RunRequest } from "../models.ts";
import { getRun, listRuns, readRunResult, readSearchCandidate, readTaskTrials } from "../runs/artifacts.ts";
import { run } from "../runs/index.ts";
import type { RunEffects } from "../runs/index.ts";
import { route } from "./route.ts";
import type { Call, Route } from "./route.ts";

type SessionBody = z.infer<typeof SearchBody> | z.infer<typeof PilotBody>;

/** Listens for the request's signal to abort; when it already has, calls `interrupt` at once and listens for nothing. */
function interruptOn(signal: AbortSignal): RunEffects["onInterrupt"] {
  return (interrupt) => {
    if (signal.aborted) {
      interrupt();
      return () => {};
    }
    signal.addEventListener("abort", interrupt, { once: true });
    return () => signal.removeEventListener("abort", interrupt);
  };
}

/** The runs directory `out` overrides, else the config's, else the repository's, looked up only when needed. */
async function runsDirectory({ context, out }: Call): Promise<string> {
  const config = await context.loadConfig();
  return resolveRunsDir(config, context.cwd, out, () => context.repositoryRoot(config.repo ?? context.cwd));
}

/** `candidate` with a file path made absolute. */
function absoluteCandidate(candidate: CandidateInput, cwd: string): CandidateInput {
  return candidate.kind === "file" ? { ...candidate, path: resolve(cwd, candidate.path) } : candidate;
}

/** Runs `request` with the harness, judge, repository and runs directory that `body`, the config and `call` give. */
async function startRun(body: SessionBody, request: RunRequest, { context, signal, out }: Call): Promise<RunOutput> {
  // Taken before the repository lookup, so no git command inherits the credentials.
  const access = await context.openRunAccess();
  const config = await context.loadConfig();
  const harness = resolveHarness(config, body.harness);
  const judge = resolveJudge(config, body.judge);
  const repository = await context.repositoryRoot(resolve(context.cwd, body.repo ?? config.repo ?? "."));
  const runsDir = await resolveRunsDir(config, context.cwd, out, async () => repository);
  const effects = { ...(await context.runEffects()), onInterrupt: interruptOn(signal) };
  return run({ request, repository, git: context.git(repository), runsDir, harness, judge, entrypoint: context.entrypoint }, access, effects);
}

/** What every run request takes from `body`, with its benchmark path absolute. */
function requestFields(body: SessionBody, cwd: string) {
  return { benchmark: resolve(cwd, body.benchmark), budgetUSD: body.budgetUSD, ...(body.concurrency !== undefined && { concurrency: body.concurrency }) };
}

/** The request a pilot or comparison body makes, with its paths absolute, continuing run `resume` if given. */
function comparisonRequest(body: z.infer<typeof ResumeBody>, cwd: string, resume?: RunId): RunRequest {
  const shared = { ...requestFields(body, cwd), tasks: body.tasks, ...(body.trials !== undefined && { trials: body.trials }), ...(resume !== undefined && { resume }) };
  return body.command === "compare"
    ? { command: "compare", ...shared, candidates: body.candidates.map((candidate) => absoluteCandidate(candidate, cwd)) }
    : { command: "pilot", ...shared };
}

function inspectionRoutes(): Array<Route> {
  const listed = z.strictObject({});
  const identified = listed.extend({ id: RunId });
  return [
    route({
      method: "GET", path: "/api/runs", usesRuns: true, parameters: listed, output: z.array(RunSummary),
      run: async (_params, call) => listRuns(await runsDirectory(call)),
    }),
    route({
      method: "GET", path: "/api/runs/:id", usesRuns: true, parameters: identified, output: RunRecord,
      run: async ({ id }, call) => getRun(await runsDirectory(call), id),
    }),
    route({
      method: "GET", path: "/api/runs/:id/result", usesRuns: true, parameters: identified, output: RunResult,
      run: async ({ id }, call) => readRunResult(await runsDirectory(call), id),
    }),
    route({
      method: "GET", path: "/api/runs/:id/tasks/:taskId/trials", usesRuns: true, parameters: identified.extend({ taskId: TaskId }), output: z.array(TrialState),
      run: async ({ id, taskId }, call) => readTaskTrials(await runsDirectory(call), id, taskId),
    }),
    route({
      method: "GET", path: "/api/runs/:id/candidate", usesRuns: true, parameters: identified, output: SearchCandidate,
      run: async ({ id }, call) => readSearchCandidate(await runsDirectory(call), id),
    }),
  ];
}

function startRoutes(): Array<Route> {
  const none = z.strictObject({});
  return [
    route({
      method: "POST", path: "/api/runs/pilot", usesRuns: true, parameters: none, body: PilotBody, output: RunOutput,
      run: ({ body }, call) => startRun(body, comparisonRequest({ ...body, command: "pilot" }, call.context.cwd), call),
    }),
    route({
      method: "POST", path: "/api/runs/compare", usesRuns: true, parameters: none, body: CompareBody, output: RunOutput,
      run: ({ body }, call) => startRun(body, comparisonRequest({ ...body, command: "compare" }, call.context.cwd), call),
    }),
    route({
      method: "POST", path: "/api/runs/search", usesRuns: true, parameters: none, body: SearchBody, output: RunOutput,
      run: ({ body }, call) => startRun(body, { command: "search", ...requestFields(body, call.context.cwd), tasks: body.tasks }, call),
    }),
    route({
      method: "POST", path: "/api/runs/:id/resume", usesRuns: true, parameters: z.strictObject({ id: RunId }), body: ResumeBody, output: RunOutput,
      run: ({ params, body }, call) => startRun(body, comparisonRequest(body, call.context.cwd, params.id), call),
    }),
  ];
}

export function runRoutes(): Array<Route> {
  return [...inspectionRoutes(), ...startRoutes()];
}
