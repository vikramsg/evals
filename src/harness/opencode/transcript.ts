/**
 * What an OpenCode session's messages say it read and why it failed. The session runner loads this module inside SRT.
 */
import type { OpenCode } from "@opencode/sdk";
import { z } from "zod";
import { workspacePath } from "../session.ts";

/** One message of an OpenCode session. */
export type Message = Awaited<ReturnType<OpenCode.Interface["sessions"]["context"]>>[number];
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
