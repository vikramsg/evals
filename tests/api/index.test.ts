import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { z } from "zod";
import { send } from "./context.ts";

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "evals-api-"));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

const get = (path: string, out?: string) => send(cwd, { method: "GET", path, ...(out && { out }) });

test("documents every route with its generated schemas, without touching the host", async () => {
  const document = z.array(z.object({ method: z.string(), path: z.string(), parameters: z.looseObject({}), output: z.looseObject({}) }).loose()).parse(await get("/api/doc"));
  expect(document.map(({ method, path }) => `${method} ${path}`)).toEqual([
    "GET /api/doc", "GET /api/schemas/:name", "GET /api/config",
    "GET /api/runs", "GET /api/runs/:id", "GET /api/runs/:id/result", "GET /api/runs/:id/tasks/:taskId/trials", "GET /api/runs/:id/candidate",
    "POST /api/runs/pilot", "POST /api/runs/compare", "POST /api/runs/search", "POST /api/runs/:id/resume",
    "POST /api/judge", "POST /api/calibrate",
    "GET /api/skills", "GET /api/skills/:name", "POST /api/skills/:name/install",
  ]);
  expect(document).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: "/api/skills/:name", parameters: expect.objectContaining({ properties: expect.objectContaining({ file: expect.objectContaining({ default: "SKILL.md" }) }) }) }),
    expect.objectContaining({
      path: "/api/calibrate",
      body: expect.objectContaining({ oneOf: [expect.objectContaining({ required: expect.arrayContaining(["kind", "benchmark"]) }), expect.objectContaining({ required: expect.arrayContaining(["kind", "suite"]) })] }),
    }),
  ]));
});

test.each([
  { name: "benchmark", required: ["problem", "tasks"] },
  { name: "config", properties: ["repo", "runsDir", "model", "harnesses", "defaultHarness"] },
  { name: "candidate", required: ["description", "edits"] },
])("returns the JSON Schema of a $name as a user writes it", async ({ name, required = [], properties = [] }) => {
  const schema = z.object({ type: z.literal("object"), required: z.array(z.string()).default([]), properties: z.record(z.string(), z.unknown()) }).parse(await get(`/api/schemas/${name}`));
  expect(schema.required).toEqual(expect.arrayContaining(required));
  expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(properties));
});

test("returns the resolved evals config", async () => {
  const config = { repo: "/repo", model: { providerID: "azure", id: "model" } };
  expect(await send(cwd, { method: "GET", path: "/api/config" }, { loadConfig: async () => config })).toEqual(config);
});

test("rejects an unknown path, schema or method that does not apply to a path", async () => {
  await expect(get("/api/unknown")).rejects.toThrow(/unknown API route/);
  await expect(get("/api/schemas/suite")).rejects.toThrow(/name/);
  await expect(send(cwd, { method: "POST", path: "/api/doc" })).rejects.toThrow(/unknown API route/);
});

test("rejects --out on routes that do not use runs", async () => {
  await expect(get("/api/doc", "custom")).rejects.toThrow(/does not accept --out/);
});

test("rejects --data on a GET before reading it", async () => {
  await expect(send(cwd, { method: "GET", path: "/api/doc", data: { kind: "file", path: "file" } })).rejects.toThrow(/does not accept --data/);
});

test("rejects a query parameter the route does not take, or one that repeats a path parameter", async () => {
  await expect(get("/api/doc?verbose=1")).rejects.toThrow(/verbose/);
  await expect(get("/api/skills/agent-eval?name=other")).rejects.toThrow(/parameter name is given more than once/);
});
