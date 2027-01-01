/**
 * The application's one boundary: every action the CLI offers is a route here. A request names a route by its method
 * and path; path segments and query parameters are parsed together with the route's parameters, and a POST's JSON body
 * with its body schema.
 */
import { z } from "zod";
import { Benchmark, Config, ContextChange } from "../models.ts";
import type { ApiRequest } from "../models.ts";
import { judgeRoutes } from "./judge.ts";
import { JsonSchema, RouteCatalog, route } from "./route.ts";
import type { ApiContext, ApiOutput, Route } from "./route.ts";
import { runRoutes } from "./runs.ts";
import { skillRoutes } from "./skills.ts";

export type { ApiContext, ApiOutput } from "./route.ts";

/** The documents whose JSON Schema `GET /api/schemas/:name` returns: a benchmark module's export, the evals config and a candidate file. */
const SchemaName = z.enum(["benchmark", "config", "candidate"]);
const schemas = { benchmark: Benchmark, config: Config, candidate: ContextChange } satisfies Record<z.infer<typeof SchemaName>, z.ZodType>;

function routes(): Array<Route> {
  const none = z.strictObject({});
  const catalog: Array<Route> = [
    route({
      method: "GET", path: "/api/doc", parameters: none, output: RouteCatalog,
      run: () => catalog.map(({ method, path, parameters, body, output }) => ({
        method, path, parameters: z.toJSONSchema(parameters, { io: "input" }), output: z.toJSONSchema(output),
        ...(body && { body: z.toJSONSchema(body, { io: "input" }) }),
      })),
    }),
    route({
      method: "GET", path: "/api/schemas/:name", parameters: z.strictObject({ name: SchemaName }), output: JsonSchema,
      // What a user writes, before defaults apply.
      run: ({ name }) => z.toJSONSchema(schemas[name], { io: "input" }),
    }),
    route({
      method: "GET", path: "/api/config", parameters: none, output: Config,
      run: (_params, { context }) => context.loadConfig(),
    }),
    ...runRoutes(),
    ...judgeRoutes(),
    ...skillRoutes(),
  ];
  return catalog;
}

/** The parameters a route template's `:name` segments take from the path's decoded segments; undefined when it does not match. */
function pathParameters(template: string, segments: ReadonlyArray<string>): Array<[string, string]> | undefined {
  const expected = template.split("/");
  if (segments.length !== expected.length) {
    return undefined;
  }
  const params: Array<[string, string]> = [];
  for (const [index, segment] of expected.entries()) {
    const part = segments[index];
    if (segment.startsWith(":") && part) {
      params.push([segment.slice(1), part]);
    } else if (segment !== part) {
      return undefined;
    }
  }
  return params;
}

/** The path and query parameters together. Throws when a name is given twice. */
function parameterValues(params: ReadonlyArray<[string, string]>, query: URLSearchParams): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [name, value] of [...params, ...query]) {
    if (Object.hasOwn(values, name)) {
      throw new Error(`parameter ${name} is given more than once`);
    }
    values[name] = value;
  }
  return values;
}

export async function api(request: ApiRequest, signal: AbortSignal, context: ApiContext): Promise<ApiOutput> {
  const { method, path } = request;
  const url = new URL(path, "http://evals.invalid");
  const segments = url.pathname.split("/").map((segment) => decodeURIComponent(segment));
  for (const route of routes()) {
    if (route.method !== method) {
      continue;
    }
    const params = pathParameters(route.path, segments);
    if (params !== undefined) {
      return route.execute(parameterValues(params, url.searchParams), request, { context, signal });
    }
  }
  throw new Error(`unknown API route: ${method} ${url.pathname}`);
}
