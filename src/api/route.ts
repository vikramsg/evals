import { resolve } from "node:path";
import type { DestinationStream } from "pino";
import { z } from "zod";
import type { Git } from "../benchmark/fixture.ts";
import type { RunAccess, SingleModelAccess } from "../harness/index.ts";
import { safeParseJson } from "../json.ts";
import type { ApiMethod, ApiRequest, CalibrationResult, Config, DataSource, Judgment, Model, RunOutput, RunRecord, RunResult, RunSummary, SearchCandidate, SkillDocument, SkillInstallResult, SkillSummary, TrialState } from "../models.ts";
import type { RunEffects } from "../runs/index.ts";

export const JsonSchema = z.looseObject({});
export const RouteCatalog = z.array(z.object({
  method: z.string(), path: z.string(),
  parameters: JsonSchema, body: JsonSchema.optional(), output: JsonSchema,
}));

/** What any route replies. */
export type ApiOutput =
  | z.infer<typeof RouteCatalog> | z.infer<typeof JsonSchema> | Config
  | Array<RunSummary> | RunRecord | RunResult | Array<TrialState> | SearchCandidate | RunOutput
  | Judgment | CalibrationResult
  | Array<SkillSummary> | SkillDocument | SkillInstallResult;

/** What the API needs from its host: files, configuration, Git, model and harness access, and where output goes. */
export type ApiContext = {
  /** The directory relative paths in a request, and a `--data @<file>` path, are relative to. */
  cwd: string;
  readDataFile(path: string, signal: AbortSignal): Promise<string>;
  readStdin(signal: AbortSignal): Promise<string>;
  /** The evals config, with its locations absolute. */
  loadConfig(): Promise<Config>;
  /** The Git root of `path`. */
  repositoryRoot(path: string): Promise<string>;
  git(repository: string): Git;
  /** Opens calls to `model`; dispose it to release them. */
  openModelCaller(model: Model): Promise<SingleModelAccess>;
  /** Opens access for a run; called before any repository lookup, so no Git command inherits its credentials. */
  openRunAccess(): Promise<RunAccess>;
  /** A run's effects, except how it listens for interrupts, which the request's signal gives. */
  runEffects(): Promise<Omit<RunEffects, "onInterrupt">>;
  /** The module a sandboxed session runs. */
  entrypoint: string;
  /** Where calibration logs each case's verdict as it is judged. */
  progress: DestinationStream;
  /** The directory of the bundled skills. */
  skillsRoot: string;
};

/** One request as a route runs it: the host, the request's signal and its runs directory override. */
export type Call = { context: ApiContext; signal: AbortSignal; out: string | undefined };

export type Route = {
  method: ApiMethod;
  path: string;
  parameters: z.ZodType;
  body?: z.ZodType;
  output: z.ZodType;
  execute(params: Record<string, string>, request: ApiRequest, call: Omit<Call, "out">): Promise<ApiOutput>;
};

async function readData(data: DataSource, context: ApiContext, signal: AbortSignal): Promise<string> {
  switch (data.kind) {
    case "inline":
      return data.text;
    case "file":
      return context.readDataFile(resolve(context.cwd, data.path), signal);
    case "stdin":
      return context.readStdin(signal);
  }
}

async function readBody<T>(schema: z.ZodType<T>, data: DataSource | undefined, context: ApiContext, signal: AbortSignal): Promise<T> {
  if (data === undefined) {
    throw new Error("this operation requires --data");
  }
  const parsed = safeParseJson(await readData(data, context, signal), schema);
  if (parsed.kind === "json") {
    throw new Error("--data must contain valid JSON");
  }
  if (parsed.kind === "schema") {
    throw parsed.error;
  }
  return parsed.data;
}

/**
 * A route: its path parameters and query parameters parsed together with `parameters`, a POST's body with `body`. Only
 * a route that `usesRuns` accepts `--out`, the runs directory override.
 */
export function route<Params, Output extends ApiOutput, Body = never>(definition: {
  path: string;
  parameters: z.ZodType<Params>;
  output: z.ZodType<Output>;
  usesRuns?: true;
} & (
  | { method: "GET"; run: (params: Params, call: Call) => Output | Promise<Output> }
  | { method: "POST"; body: z.ZodType<Body>; run: (request: { params: Params; body: Body }, call: Call) => Output | Promise<Output> }
)): Route {
  const { method, path, parameters, output, usesRuns } = definition;
  return {
    method, path, parameters, output, ...(definition.method === "POST" && { body: definition.body }),
    async execute(values, { data, out }, { context, signal }) {
      const params = parameters.parse(values);
      if (out !== undefined && !usesRuns) {
        throw new Error("this route does not accept --out");
      }
      if (definition.method === "POST") {
        return definition.run({ params, body: await readBody(definition.body, data, context, signal) }, { context, signal, out });
      }
      if (data !== undefined) {
        throw new Error("this operation does not accept --data");
      }
      return definition.run(params, { context, signal, out });
    },
  };
}
