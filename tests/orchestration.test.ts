import { expect, test } from "vitest";
import { retry } from "../src/orchestration.ts";

/** Runs `retry` over `results` in turn, recording each retried result with its attempt number. */
async function retried(results: ReadonlyArray<number>, shouldRetry: (result: number) => boolean) {
  const left = [...results];
  const seen: Array<[number, number]> = [];
  const result = await retry(async () => left.shift() ?? -1, { attempts: 3, shouldRetry, onRetry: (value, attempt) => void seen.push([value, attempt]) });
  return { result, seen, runs: results.length - left.length };
}

test("retry runs work again while shouldRetry holds, up to its attempts, and returns the last result", async () => {
  expect(await retried([1, 2, 3, 4], () => true)).toEqual({ result: 3, seen: [[1, 1], [2, 2]], runs: 3 });
});

test("retry returns the first result shouldRetry rejects without running work again", async () => {
  expect(await retried([1, 2, 3], (result) => result < 2)).toEqual({ result: 2, seen: [[1, 1]], runs: 2 });
});
