import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { agyHarness } from "../../../src/harness/agy/session.ts";
import type { SessionJob } from "../../../src/harness/environment.ts";
import type { AgyHarness, PermissionRule, SessionReport } from "../../../src/models.ts";
import { fakeAgy } from "./fakes.ts";
import type { FakeAgy } from "./fakes.ts";

let dir: string;
/** Owns each test's harness models and session runners. */
let resources: AsyncDisposableStack;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "evals-agy-")));
  resources = new AsyncDisposableStack();
});
afterEach(async () => {
  await resources.disposeAsync();
  await rm(dir, { recursive: true, force: true });
});

const harness: AgyHarness = { kind: "agy", model: "gemini-4-neon-high" };

const job = (overrides: Partial<SessionJob> = {}): SessionJob => ({
  seed: [],
  prompt: "Do it",
  stopCondition: { kind: "completion" },
  permissions: [],
  prepare: async () => {},
  timeoutMs: 10_000,
  signal: new AbortController().signal,
  ...overrides,
});

/** Runs one session on a fake agy and returns its report, or the failure it ended with. */
function session(fake: FakeAgy = {}, options: { permissions?: Array<PermissionRule>; maxSteps?: number; env?: NodeJS.ProcessEnv } = {}) {
  const agy = fakeAgy(fake, { dataDirectory: join(dir, "home", ".gemini"), ...(options.env && { env: options.env }) });
  const judge = { call: () => Promise.reject(new Error("no judge calls")), [Symbol.asyncDispose]: async () => {} };
  const adapter = agyHarness(harness, async () => judge, agy.effects);
  const opening = adapter.open({ providerID: "azure", id: "judge" }, resources).then((models) =>
    models.openSessionRunner({ maxStepsPerSession: options.maxSteps ?? 200, entrypoint: "", repository: "", runs: "", sessionsRoot: dir, resources }),
  );
  const permissions = options.permissions ?? [];
  return { agy, run: async (overrides: Partial<SessionJob> = {}) => (await opening).run(job({ permissions, ...overrides }), async (_workspace, report) => report) };
}

describe("agy session", () => {
  test("starts agy sandboxed in the workspace, sets accept-edits and the harness's model, and reports the last message, reads and tokens at no cost", async () => {
    const { agy, run } = session({
      prompt: async (turn) => {
        await turn.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Looking." } });
        await turn.update({ sessionUpdate: "tool_call", toolCallId: "r1", title: "Read README.md", kind: "read", locations: [{ path: join(turn.workspace, "README.md") }] });
        await turn.update({ sessionUpdate: "tool_call_update", toolCallId: "r1", status: "completed" });
        await turn.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All " } });
        await turn.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done." } });
        return { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 2 } };
      },
    });
    const ended = await run({ bin: "tools/bin" });

    const report: SessionReport = {
      response: "All done.",
      end: { kind: "finished", outcome: "succeeded" },
      models: [{ providerID: "agy", id: "gemini-4-neon-high", variant: "default" }],
      filesRead: ["README.md"],
      costUSD: 0,
      tokens: { input: 10, output: 5, reasoning: 2 },
    };
    expect(ended).toEqual({ kind: "ok", value: report });
    expect(agy.methods()).toEqual(["initialize", "session/new", "session/set_mode", "session/set_model", "session/prompt"]);
    expect(agy.received.slice(2, 4).map(({ params }) => params)).toEqual([{ sessionId: "s1", modeId: "accept-edits" }, { sessionId: "s1", modelId: "gemini-4-neon-high" }]);
    const [start] = agy.starts;
    expect(start?.argv).toEqual(["acp", "--sandbox", "--process-per-session", "--stdio", "--disable-telemetry"]);
    expect(start?.cwd).toMatch(/\/session-[^/]+\/workspace$/);
    expect(start?.env.PATH).toBe(`${start?.cwd}/tools/bin:/usr/bin:/bin`);
    expect(agy.inputsClosed()).toBe(1);
    expect(agy.kills()).toBe(0);
    expect(await readdir(dir)).toEqual([]);
  });

  test("starts agy with only its home, locale, paths and keyring session from the host environment", async () => {
    const env = { HOME: "/home/user", PATH: "/usr/bin", LANG: "C.UTF-8", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1/bus", GITHUB_TOKEN: "ghp_secret", OPENAI_API_KEY: "sk-secret", SSH_AUTH_SOCK: "/tmp/agent" };
    const { agy, run } = session({}, { env });
    await run();
    expect(agy.starts[0]?.env).toEqual({ HOME: "/home/user", PATH: "/usr/bin", LANG: "C.UTF-8", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1/bus" });
  });

  test("refuses a model agy does not offer before any prompt, and still lets agy exit", async () => {
    const { agy, run } = session({ models: ["gemini-4-carbon-low"] });
    await expect(run()).rejects.toThrow(/offers no model gemini-4-neon-high; it offers gemini-4-carbon-low/);
    expect(agy.methods()).not.toContain("session/prompt");
    expect([agy.inputsClosed(), agy.kills()]).toEqual([1, 0]);
  });

  test("a prompt agy fails, such as without a sign-in, is a failed session with agy's reason", async () => {
    const { run } = session({ errors: { "session/prompt": { code: -32_000, message: "Authentication required" } } });
    expect(await run()).toEqual({ kind: "failed", error: "session ended failed: session/prompt failed (-32000): Authentication required", costUSD: 0 });
  });

  test("cancels the turn once the stop file exists and reports the stop", async () => {
    const { agy, run } = session({
      prompt: async (turn) => {
        await writeFile(join(turn.workspace, "sent.md"), "Sent\n");
        await turn.cancelled;
        return { stopReason: "cancelled" };
      },
    });
    const ended = await run({ stopCondition: { kind: "file-created", path: "sent.md" } });
    expect(ended).toMatchObject({ kind: "ok", value: { end: { kind: "stopped", path: "sent.md" } } });
    expect(agy.methods()).toContain("session/cancel");
    expect(agy.kills()).toBe(0);
  });

  test("stops at the agent's first question with its fields and options, and answers it cancelled", async () => {
    let answer: unknown;
    const { run } = session({
      prompt: async (turn) => {
        answer = await turn.request("elicitation/create", {
          sessionId: "s1",
          mode: "form",
          message: "Deploy where?",
          requestedSchema: { type: "object", properties: { target: { type: "string", title: "Target", description: "Deploy to staging or production?", oneOf: [{ const: "staging", title: "Staging", description: "Safe" }, { const: "production", title: "Production" }] } } },
        });
        await turn.cancelled;
        return { stopReason: "cancelled" };
      },
    });
    const ended = await run({ stopCondition: { kind: "question" } });
    expect(ended).toMatchObject({
      kind: "ok",
      value: { end: { kind: "asked", questions: [{ header: "Target", question: "Deploy to staging or production?", options: [{ label: "Staging", description: "Safe" }, { label: "Production" }], multiple: false, custom: false }] } },
    });
    expect(answer).toEqual({ action: "cancel" });
  });

  test("declines a question the harness's permissions deny, and the turn goes on", async () => {
    let answer: unknown;
    const { run } = session({
      prompt: async (turn) => {
        answer = await turn.request("elicitation/create", { sessionId: "s1", mode: "form", message: "Proceed?", requestedSchema: { type: "object" } });
        await turn.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Went ahead." } });
        return { stopReason: "end_turn" };
      },
    }, { permissions: [{ action: "question", resource: "*", effect: "deny" }] });
    expect(await run()).toMatchObject({ kind: "ok", value: { response: "Went ahead.", end: { kind: "finished", outcome: "succeeded" } } });
    expect(answer).toEqual({ action: "decline" });
  });

  test("counts each distinct tool call as one step, and cancels a session past its step cap as failed", async () => {
    let cancelledEarly = true;
    const { agy, run } = session({
      prompt: async (turn) => {
        await turn.update({ sessionUpdate: "tool_call", toolCallId: "a", kind: "execute", title: "ls" });
        for (const status of ["in_progress", "in_progress", "completed"] as const) {
          await turn.update({ sessionUpdate: "tool_call_update", toolCallId: "a", status });
        }
        await turn.update({ sessionUpdate: "tool_call", toolCallId: "b", kind: "execute", title: "ls" });
        // A permission request round-trips, so every earlier update has been read when it returns.
        await turn.request("session/request_permission", { sessionId: "s1", toolCall: { toolCallId: "b" }, options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }] });
        cancelledEarly = turn.isCancelled();
        await turn.update({ sessionUpdate: "tool_call", toolCallId: "c", kind: "execute", title: "ls" });
        await turn.cancelled;
        return { stopReason: "cancelled" };
      },
    }, { maxSteps: 2 });
    expect(await run()).toEqual({ kind: "failed", error: "session ended max-steps: agy made more than 2 tool calls", costUSD: 0 });
    expect(cancelledEarly).toBe(false);
    expect(agy.methods().filter((method) => method === "session/cancel")).toHaveLength(1);
  });

  test("a timeout or an abort cancels the turn, waits for it to end, closes agy's input and fails the session", async () => {
    const cancelling = { prompt: async (turn: { cancelled: Promise<void> }) => (await turn.cancelled, { stopReason: "cancelled" as const }) };
    const timed = session(cancelling);
    await expect(timed.run({ timeoutMs: 100 })).rejects.toThrow(/timed out/);
    const stop = new AbortController();
    const aborted = session({ prompt: async (turn) => (stop.abort(), cancelling.prompt(turn)) });
    await expect(aborted.run({ signal: stop.signal })).rejects.toThrow(/was stopped/);
    for (const { agy } of [timed, aborted]) {
      expect(agy.methods()).toContain("session/cancel");
      expect([agy.inputsClosed(), agy.kills()]).toEqual([1, 0]);
    }
  });

  test("kills agy only when it neither ends its cancelled turn nor exits after its input closes", async () => {
    const { agy, run } = session({ prompt: () => new Promise(() => {}), exitsOnClose: false });
    await expect(run({ timeoutMs: 50 })).rejects.toThrow(/timed out/);
    expect(agy.methods()).toContain("session/cancel");
    expect(agy.kills()).toBe(1);
  });

});

const selected = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });

describe("agy permission requests", () => {
  const options = [
    { optionId: "always", kind: "allow_always", name: "Always" },
    { optionId: "once", kind: "allow_once", name: "Allow" },
    { optionId: "no", kind: "reject_once", name: "Reject" },
  ];

  test("allows a workspace read once, rejects agy's data directory, a write outside the workspace and a denied command, never remembering a choice", async () => {
    const answers: Array<unknown> = [];
    const { run } = session({
      prompt: async (turn) => {
        const asks = [
          { toolCallId: "1", kind: "read", locations: [{ path: join(turn.workspace, "notes.md") }] },
          { toolCallId: "2", kind: "read", locations: [{ path: join(dir, "home", ".gemini", "antigravity-cli", "settings.json") }] },
          { toolCallId: "3", kind: "edit", locations: [{ path: join(turn.workspace, "..", "home", "x") }] },
          { toolCallId: "4", kind: "execute", title: "git push", rawInput: { command: "git push" } },
        ];
        for (const toolCall of asks) {
          answers.push(await turn.request("session/request_permission", { sessionId: "s1", toolCall, options }));
        }
        return { stopReason: "end_turn" };
      },
    }, { permissions: [{ action: "bash", resource: "git push*", effect: "deny" }] });
    await run();
    expect(answers).toEqual([selected("once"), selected("no"), selected("no"), selected("no")]);
  });

  test("a denied read, even one agy announced before asking, is neither a file read nor a step", async () => {
    const { run } = session({
      prompt: async (turn) => {
        const toolCall = { toolCallId: "outside", kind: "read" as const, title: "Read hosts", locations: [{ path: "/etc/hosts" }] };
        await turn.update({ sessionUpdate: "tool_call", ...toolCall });
        await turn.request("session/request_permission", { sessionId: "s1", toolCall, options });
        const inside = { toolCallId: "inside", kind: "read" as const, locations: [{ path: join(turn.workspace, "notes.md") }] };
        await turn.request("session/request_permission", { sessionId: "s1", toolCall: inside, options });
        return { stopReason: "end_turn" };
      },
    }, { maxSteps: 1 });
    expect(await run()).toMatchObject({ kind: "ok", value: { filesRead: ["notes.md"], end: { kind: "finished", outcome: "succeeded" } } });
  });
});
