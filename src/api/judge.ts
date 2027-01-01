/** Routes that call a judge model: one case, or a calibration suite. */
import { resolve } from "node:path";
import { z } from "zod";
import { loadBenchmark } from "../benchmark/index.ts";
import { resolveJudge } from "../config.ts";
import { benchmarkCalibration, calibrateSuite } from "../judge/calibration.ts";
import { judgeCase, newBlindId } from "../judge/judgment.ts";
import { CalibrateBody, CalibrationResult, JudgeBody, Judgment } from "../models.ts";
import type { CalibrationSuite } from "../models.ts";
import { route } from "./route.ts";
import type { Call, Route } from "./route.ts";

/** The suite `body` names: given inline, or built from the benchmark's calibration cases. */
async function calibrationSuite(body: CalibrateBody, { context }: Call): Promise<CalibrationSuite> {
  if (body.kind === "inline") {
    return body.suite;
  }
  const config = await context.loadConfig();
  const judge = resolveJudge(config, body.judge);
  const repository = await context.repositoryRoot(resolve(context.cwd, body.repo ?? config.repo ?? "."));
  const { benchmark } = await loadBenchmark(resolve(context.cwd, body.benchmark), context.git(repository));
  return benchmarkCalibration(benchmark, judge, body.only);
}

export function judgeRoutes(): Array<Route> {
  const none = z.strictObject({});
  return [
    route({
      method: "POST", path: "/api/judge", parameters: none, body: JudgeBody, output: Judgment,
      run: async ({ body: { model, case: item, blindId, timeoutMinutes } }, { context, signal }) => {
        signal.throwIfAborted();
        await using access = await context.openModelCaller(model);
        signal.throwIfAborted();
        return await judgeCase(access.call, blindId ?? newBlindId(), item, { timeoutMs: Math.ceil(timeoutMinutes * 60_000), signal });
      },
    }),
    route({
      method: "POST", path: "/api/calibrate", parameters: none, body: CalibrateBody, output: CalibrationResult,
      run: async ({ body }, call) => {
        const { budgetUSD, only, cases, concurrency } = body;
        const selection = { budgetUSD, ...(only && { only }), ...(cases && { cases }), ...(concurrency !== undefined && { concurrency }) };
        // OpenCode's config is read only once the suite and selection are valid.
        return calibrateSuite(await calibrationSuite(body, call), selection, call.signal, { openModelCaller: (model) => call.context.openModelCaller(model), progress: call.context.progress });
      },
    }),
  ];
}
