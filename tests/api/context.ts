import { join } from "node:path";
import { api } from "../../src/api/index.ts";
import type { ApiContext, ApiOutput } from "../../src/api/index.ts";
import type { ApiRequest } from "../../src/models.ts";

async function unexpected(): Promise<never> {
  throw new Error("unexpected effect");
}

/** The package's bundled skills. */
export const bundledSkills = join(import.meta.dirname, "..", "..", "skills");

/** A host in `cwd` with no config, `cwd` as its repository, the bundled skills, and every other effect failing the test. */
export function apiContext(cwd: string, overrides: Partial<ApiContext> = {}): ApiContext {
  return {
    cwd,
    readStdin: unexpected,
    readDataFile: unexpected,
    loadConfig: async () => ({}),
    repositoryRoot: async () => cwd,
    git: () => unexpected,
    openModelCaller: unexpected,
    openRunAccess: unexpected,
    runEffects: unexpected,
    entrypoint: "/evals/cli.js",
    progress: { write: () => {} },
    skillsRoot: bundledSkills,
    ...overrides,
  };
}

/** `request` with `body` as its inline JSON data. */
export function withBody(request: Omit<ApiRequest, "data">, body: unknown): ApiRequest {
  return { ...request, data: { kind: "inline", text: JSON.stringify(body) } };
}

/** Sends `request` to a host in `cwd` with `overrides`. */
export function send(cwd: string, request: ApiRequest, overrides: Partial<ApiContext> = {}): Promise<ApiOutput> {
  return api(request, new AbortController().signal, apiContext(cwd, overrides));
}
