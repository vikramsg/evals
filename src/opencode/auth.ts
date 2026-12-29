import type { OpenCode } from "@opencode/sdk";
import { setTimeout as sleep } from "node:timers/promises";
import type { SessionLaunchRequest } from "./schema.ts";

/** Whether OpenCode in `directory` lists `model`. */
async function modelListed(opencode: Pick<OpenCode.Interface, "model">, directory: string, model: SessionLaunchRequest["model"]): Promise<boolean> {
  const { data } = await opencode.model.list({ location: { directory } });
  return data.some((info) => info.providerID === model.providerID && info.id === model.id);
}

export function prepareSessionAuth(launch: SessionLaunchRequest, env: NodeJS.ProcessEnv, temporary: string): void {
  if (launch.kind === "subscription") {
    env.CLAUDE_CODE_OAUTH_TOKEN = launch.token;
    env.OPENCODE_CLAUDE_PATH = launch.executable;
    env.CLAUDE_CODE_TMPDIR = temporary;
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  }
}

/**
 * Stores the launch's credential in the session's fresh database and waits until OpenCode lists the session's model: a
 * provider lists its models only once it is signed in. A Claude subscription signs in through Claude Code. The host
 * bounds the session.
 */
export async function connectSessionAuth(
  launch: SessionLaunchRequest,
  opencode: Pick<OpenCode.Interface, "credential" | "model">,
  directory: string,
): Promise<void> {
  const { model } = launch;
  if (launch.kind === "subscription") {
    await opencode.credential.create({ integrationID: model.providerID, value: { type: "external", methodID: "claude-login" }, activate: true });
  } else {
    await opencode.credential.create({ ...launch.credential, activate: true });
  }
  while (!(await modelListed(opencode, directory, model))) {
    await sleep(250);
  }
}
