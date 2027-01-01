/**
 * Opt-in checks that the stand-in `gh` runs in a real sandboxed session, against a fake model endpoint so no paid model
 * is called: its pull request ends the session as a `file-created` stop, and an unavailable command fails without
 * ending the trial. Set `EVALS_TEST_ENTRYPOINT` to an installed `dist/cli.js` to check the stand-in from a package.
 */
import { dirname, extname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { runTrial } from "../../src/runs/execution.ts";
import { hostGit } from "../../src/benchmark/fixture.ts";
import type { FixturePlan } from "../../src/benchmark/fixture.ts";
import { ghStandIn } from "../../src/benchmark/gh.ts";
import type { Trial } from "../../src/models.ts";
import { denyQuestions, startRealHost } from "./host.ts";

let real: Awaited<ReturnType<typeof startRealHost>>;
beforeAll(async () => {
  real = await startRealHost();
});
afterAll(async () => {
  await real?.[Symbol.asyncDispose]();
});

const pullRequest = ".git/evals/pull-request.md";
const plan: FixturePlan = { committed: new Map([["README.md", { content: Buffer.from("# Widgets\n"), executable: false }]]), uncommitted: new Map() };
const create = "gh pr create --title 'docs: explain widgets' --body-file - <<'EOF'\nWidgets render in the sidebar.\nEOF";
const document = '---\ntitle: "docs: explain widgets"\nbase: "main"\nhead: "main"\ndraft: false\nrepository: "octo/widgets"\n---\n\nWidgets render in the sidebar.\n';

function run(id: string) {
  const { entrypoint } = real.host.runtime;
  // The stand-in module sits beside the entrypoint under test, so a packaged run uses the package's own `gh`.
  const gh = { ...ghStandIn({ repository: "octo/widgets", pullRequest }), module: join(dirname(entrypoint), "benchmark", `gh${extname(entrypoint)}`) };
  return runTrial(
    { runner: real.host, git: hostGit(real.repository, process.env) },
    { id, experimentId: "real", variant: "baseline", index: 0 } satisfies Trial,
    { prompt: "Open the pull request.", permissions: denyQuestions, stopCondition: { kind: "file-created", path: pullRequest }, outcome: { kind: "files", paths: [pullRequest] }, standIns: [gh], plan, timeoutMs: 120_000 },
    AbortSignal.timeout(150_000),
  ).then(({ outcome }) => outcome);
}

describe("stand-in gh", () => {
  test("gh pr create publishes the pull request, which stops the session and is captured", async () => {
    real.upstream.setScript([
      { tool: "shell", arguments: { command: `gh --version && ${create}`, description: "Open the pull request" } },
      // The next model step never answers, so only the interrupt can end the session.
      { hold: true },
    ]);

    expect(await run("t-gh-create")).toMatchObject({ kind: "captured", files: { [pullRequest]: document }, session: { end: { kind: "stopped", path: pullRequest } } });
  });

  test("an unavailable gh command fails with exit code 1, and the session can still open its pull request", async () => {
    real.upstream.setScript([
      { tool: "shell", arguments: { command: 'gh api repos/octo/widgets; test "$?" = 1 && ' + create, description: "Read the repository, then open the pull request" } },
      { hold: true },
    ]);

    expect(await run("t-gh-unavailable")).toMatchObject({ kind: "captured", files: { [pullRequest]: document }, session: { end: { kind: "stopped", path: pullRequest } } });
  });
});
