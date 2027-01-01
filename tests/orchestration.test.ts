import { expect, test } from "vitest";
import { retry, workPool } from "../src/orchestration.ts";

/** Runs `retry` over `results` in turn, recording each retried result. */
async function retried(results: ReadonlyArray<number>, shouldRetry: (result: number) => boolean) {
  const left = [...results];
  const seen: Array<number> = [];
  const result = await retry(async () => left.shift() ?? -1, { attempts: 3, shouldRetry, onRetry: (value) => void seen.push(value) });
  return { result, seen, runs: results.length - left.length };
}

test("retry runs work again while shouldRetry holds, up to its attempts, and returns the last result", async () => {
  expect(await retried([1, 2, 3, 4], () => true)).toEqual({ result: 3, seen: [1, 2], runs: 3 });
});

test("retry returns the first result shouldRetry rejects without running work again", async () => {
  expect(await retried([1, 2, 3], (result) => result < 2)).toEqual({ result: 2, seen: [1], runs: 2 });
});

test("workPool runs at most its concurrency at once, starting work in the order given", async () => {
  const pool = workPool(2);
  const started: Array<number> = [];
  const gates = [0, 1, 2].map(() => Promise.withResolvers<void>());
  const done = gates.map(({ promise }, index) => pool.run(async () => {
    started.push(index);
    await promise;
    return index;
  }));
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  expect(started).toEqual([0, 1]);
  gates[1]?.resolve();
  await done[1];
  gates[0]?.resolve();
  gates[2]?.resolve();
  expect(await Promise.all(done)).toEqual([0, 1, 2]);
  expect(started).toEqual([0, 1, 2]);
});

test("workPool lets running work finish and starts no queued work once some work rejects", async () => {
  const pool = workPool(2);
  const finishRunning = Promise.withResolvers<void>();
  const started: Array<string> = [];
  const running = pool.run(async () => (started.push("running"), await finishRunning.promise, "finished"));
  const failing = pool.run(async () => {
    started.push("failing");
    throw new Error("boom");
  });
  const queued = pool.run(async () => void started.push("queued"));
  await expect(failing).rejects.toThrow("boom");
  finishRunning.resolve();
  await expect(running).resolves.toBe("finished");
  await expect(queued).rejects.toThrow("boom");
  expect(started).toEqual(["running", "failing"]);
});

test("a closed workPool rejects queued work with the reason it was closed", async () => {
  const pool = workPool(1);
  pool.close(new Error("task failed"));
  await expect(pool.run(async () => "ran")).rejects.toThrow("task failed");
});
