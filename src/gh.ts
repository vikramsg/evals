/**
 * A stand-in GitHub CLI for task sessions, with no network: the module its launcher imports and runs. Its commands are
 * in `gh-command.ts`.
 */
import { spawn } from "node:child_process";
import { text } from "node:stream/consumers";
import { GhConfig, runGh } from "./gh-command.ts";
import type { StandIn } from "./models.ts";

/**
 * A stand-in `gh` for a task's `standIns`. `gh pr create` publishes the pull request it would open to the `pullRequest`
 * file, complete and once, as front matter followed by the body, so the file can be a `file-created` stop file and an
 * outcome file.
 */
export function ghStandIn(config: GhConfig): StandIn {
  return { name: "gh", module: import.meta.filename, config: GhConfig.parse(config) };
}

/** The stand-in's entry point: runs `gh` with this process's arguments and streams. */
export async function main(config: unknown, workspace: string): Promise<void> {
  const cwd = process.cwd();
  process.exitCode = await runGh(GhConfig.parse(config), workspace, process.argv.slice(2), {
    cwd,
    readStdin: () => text(process.stdin),
    git: (args) => runGit(args, cwd),
    out: (output) => process.stdout.write(output),
    err: (output) => process.stderr.write(output),
  });
}

function runGit(args: ReadonlyArray<string>, cwd: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolvePromise(stdout) : reject(new Error(stderr.trim()))));
  });
}
