/**
 * Runs one OpenCode session in-process and reports it. The CLI calls this inside SRT with the path of a request
 * file; the host reads `report.json` from the request's state directory afterwards.
 * The sandbox policy allows the runner to read its request schema, the models, JSON decoder and session driver it
 * reuses, its model naming and its sign-in adapter.
 */
import type { OpenCode } from "@opencode/sdk";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fetch as undiciFetch, ProxyAgent } from "undici";
import { z } from "zod";
import { JsonText } from "../json.ts";
import type { AskedQuestion, SessionReport } from "../models.ts";
import { runToStop, workspacePath } from "../session.ts";
import type { Stop } from "../session.ts";
import { connectSessionAuth, prepareSessionAuth } from "./auth.ts";
import { clientModel, modelRef } from "./model.ts";
import { SessionRequest } from "./schema.ts";

type Message = Awaited<ReturnType<OpenCode.Interface["sessions"]["context"]>>[number];

type Assistant = Extract<Message, { type: "assistant" }>;
type Stats = Awaited<ReturnType<OpenCode.Interface["experimental"]["session"]["stats"]>>;
type Form = Awaited<ReturnType<OpenCode.Interface["sessions"]["form"]["list"]>>[number];
type StructuredError = NonNullable<Extract<Message, { type: "idle" }>["error"]>;

const ReadArgument = z.object({ filePath: z.unknown().optional(), path: z.unknown().optional() }).transform(({ filePath, path }) => filePath ?? path).pipe(z.string());
const SkillArgument = z.object({ name: z.unknown().optional(), id: z.unknown().optional() }).transform(({ name, id }) => name ?? id).pipe(z.string());

/** A completed read or skill argument, if enough of the call has arrived to report what it read. */
export function reportedRead(name: string, input: unknown, workspace: string): string | undefined {
  switch (name) {
    case "read": {
      const parsed = ReadArgument.safeParse(input);
      return parsed.success ? workspacePath(workspace, parsed.data) : undefined;
    }
    case "skill": {
      const parsed = SkillArgument.safeParse(input);
      return parsed.success ? `skill:${parsed.data}` : undefined;
    }
  }
}

/** The questions of a question form, as the user would see them; null for any other form. */
function questionsOf(form: Form): Array<AskedQuestion> | null {
  if (form.metadata?.kind !== "question") {
    return null;
  }
  return form.fields.map((field) => ({
    header: field.title ?? "",
    question: field.description ?? "",
    options: ("options" in field ? (field.options ?? []) : []).map(({ label, description }) => ({ label, ...(description !== undefined && { description }) })),
    multiple: field.type === "multiselect",
    custom: "custom" in field && field.custom === true,
  }));
}

/**
 * OpenCode's reason a session failed: the error on its last idle message, else the last error any message carries,
 * such as a failed assistant turn or compaction. Undefined when no message carries one.
 */
export function sessionError(messages: ReadonlyArray<{ type: string; error?: StructuredError }>): string | undefined {
  const error = messages.findLast((message) => message.type === "idle")?.error ?? messages.findLast((message) => message.error !== undefined)?.error;
  return error === undefined ? undefined : describeError(error);
}

function describeError(error: StructuredError): string {
  const body = error.response?.body.trim() ?? "";
  return [
    `${error.type}${error.status === undefined ? "" : ` (${error.status})`}: ${error.message}`,
    ...(body !== "" && !error.message.includes(body) ? [body.slice(0, 500)] : []),
    ...(error.retryAfterMs === undefined ? [] : [`retry after ${error.retryAfterMs}ms`]),
  ].join("; ");
}

/**
 * Reports the session's last answer and how it ended; cost and tokens cover every session in this fresh database.
 * `stop` is why the runner interrupted the session, if it did. The session counts as stopped only when that interrupt
 * is what ended it, so a run that failed on its own is reported as failed.
 */
function report(messages: ReadonlyArray<Message>, workspace: string, stats: Stats, stop: Stop | null): SessionReport {
  const assistant = messages.filter((message): message is Assistant => message.type === "assistant");
  const last = assistant.at(-1);
  const idle = messages.findLast((message) => message.type === "idle");
  const outcome = idle?.type === "idle" ? idle.outcome : "unknown";
  const error = outcome === "succeeded" ? undefined : sessionError(messages);
  return {
    response: (last?.content ?? []).flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n"),
    end: stop !== null && outcome === "interrupted" ? stop : { kind: "finished", outcome, ...(error !== undefined && { error }) },
    models: [...new Map(assistant.map((message) => [JSON.stringify(message.model), message.model])).values()].map(modelRef),
    filesRead: filesRead(assistant, workspace),
    costUSD: stats.cost,
    tokens: { input: stats.tokens.input, output: stats.tokens.output, reasoning: stats.tokens.reasoning },
  };
}

/** The workspace files the assistant's tool calls read, in order of first read. */
function filesRead(assistant: ReadonlyArray<Assistant>, workspace: string): Array<string> {
  const read = new Set<string>();
  for (const part of assistant.flatMap(({ content }) => content)) {
    const path = part.type === "tool" ? reportedRead(part.name, "input" in part.state ? part.state.input : undefined, workspace) : undefined;
    if (path !== undefined) {
      read.add(path);
    }
  }
  return [...read];
}

/**
 * The seed turns as OpenCode session messages. Their IDs sort before any ID OpenCode generates, so the prompt follows
 * them, and each assistant turn names the session's model.
 */
function seedMessages(request: SessionRequest, now: number) {
  return request.seed.map((turn, index) => {
    const id = `msg_0000seed${String(index).padStart(4, "0")}`;
    const created = now - (request.seed.length - index) * 1000;
    return turn.role === "user"
      ? { id, type: "user", text: turn.text, time: { created } }
      : { id, type: "assistant", agent: request.agent, model: clientModel(request.launch.model), content: [{ type: "text", text: turn.text }], time: { created, completed: created }, finish: "stop" };
  });
}

async function openSessionSdk(request: SessionRequest, env: NodeJS.ProcessEnv, resources: AsyncDisposableStack) {
  // SRT's proxy is the only route out of the sandbox, and OpenCode's embedded host does not read proxy variables.
  // Register the proxy first so OpenCode is disposed before it closes and no request still uses it.
  const dispatcher = resources.adopt(new ProxyAgent(z.url().parse(env.HTTPS_PROXY)), (agent) => agent.close());
  // Loaded here, not at the top, so importing this module's helpers does not load OpenCode.
  const sdk = await import("@opencode/sdk");
  return resources.use(await sdk.OpenCode.create({
    database: { path: join(request.state, "opencode.db") },
    config: { directory: join(request.state, "config"), content: JSON.stringify(request.launch.config), claude: false },
    instructions: { claude: false },
    models: { fetch: false },
    fs: { filewatcher: false },
    fetch: (input, init) => undiciFetch(input, { ...init, dispatcher }),
  }));
}

async function createSession(opencode: OpenCode.Interface, request: SessionRequest): Promise<string> {
  const location = { directory: request.workspace };
  const created = await opencode.sessions.create({
    location,
    agent: request.agent,
    model: clientModel(request.launch.model),
    permissions: request.permissions,
  });
  if (request.seed.length === 0) {
    return created.id;
  }
  // The seed needs the project and settings OpenCode assigned to the empty session.
  const seeded = await opencode.experimental.session.import({
    info: { ...created, id: `ses_0000seed${created.id.slice("ses_".length)}` },
    messages: seedMessages(request, Date.now()),
    location,
  });
  await opencode.sessions.remove({ sessionID: created.id });
  return seeded.id;
}

/**
 * Runs the request's prompt until its stop condition and writes `report.json` into its state directory. `env` is this
 * process's environment, which the tools the agent starts inherit.
 */
async function runSession(request: SessionRequest, env: NodeJS.ProcessEnv): Promise<void> {
  // SRT points TMPDIR at a directory every sandboxed process shares; tools started by the agent inherit this one.
  const temporary = join(request.state, "tmp");
  env.TMPDIR = temporary;
  await mkdir(temporary);
  // Claude Code cannot start in the inherited host directory, which the sandbox denies.
  process.chdir(request.workspace);
  prepareSessionAuth(request.launch, env, temporary);
  await using resources = new AsyncDisposableStack();
  const opencode = await openSessionSdk(request, env, resources);
  await connectSessionAuth(request.launch, opencode, request.workspace);
  const sessionID = await createSession(opencode, request);
  const stop = await runToStop(request.stopCondition, request.workspace, {
    prompt: async () => void (await opencode.sessions.prompt({ sessionID, text: request.prompt })),
    idle: () => opencode.experimental.session.wait({ sessionID }),
    interrupt: async () => (await opencode.sessions.interrupt({ sessionID })).interrupted,
    questions: async () => (await opencode.sessions.form.list({ sessionID })).map(questionsOf).find((questions) => questions !== null) ?? null,
  });
  const messages = await opencode.sessions.context({ sessionID });
  const stats = await opencode.experimental.session.stats();
  await writeFile(join(request.state, "report.json"), JSON.stringify(report(messages, request.workspace, stats, stop)));
}

/** Runs the session the request file at `requestPath` describes, in a process whose environment is `env`. */
export async function runSessionFile(requestPath: string, env: NodeJS.ProcessEnv): Promise<void> {
  const raw = JsonText.safeDecode(await readFile(requestPath, "utf8"));
  if (!raw.success) {
    throw new Error("the session request is not valid JSON");
  }
  const request = SessionRequest.safeParse(raw.data);
  if (!request.success) {
    throw new Error("invalid session request");
  }
  await runSession(request.data, env);
}
