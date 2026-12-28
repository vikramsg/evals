/**
 * How a command schedules paid work: a spending limit that stops admitting new work, a cap on work in flight, and a
 * bounded retry.
 */

/** Why work a budget did not admit has no result. */
export const notStarted = "not started: the run was stopped or the budget was spent";

/** A run's spending: whether new work may start, and the cost recorded so far in USD. */
export type Budget = {
  /** Whether new work may start: the run was not stopped and the recorded cost has not passed the budget. */
  admit: () => boolean;
  spend: (costUSD: number) => void;
  spent: () => number;
};

/**
 * Tracks recorded cost against `budgetUSD`. Work already started finishes and is recorded, so the spent total can pass
 * the budget; once it does, or `signal` aborts, nothing new is admitted.
 */
export function trackBudget(budgetUSD: number, signal: AbortSignal): Budget {
  let spentUSD = 0;
  return {
    spent: () => spentUSD,
    spend: (costUSD: number) => { spentUSD += costUSD; },
    admit: () => !signal.aborted && spentUSD <= budgetUSD,
  };
}

/**
 * Runs `work` on at most `concurrency` items at a time and returns the results in the items' order. After a failure no
 * new item starts, and it rejects once the running ones end.
 */
export async function mapConcurrently<T, R>(items: ReadonlyArray<T>, concurrency: number, work: (item: T) => Promise<R>): Promise<Array<R>> {
  const results: Array<R> = [];
  // Workers share one iterator, so each item is taken exactly once.
  const queue = items.entries();
  let failed = false;
  const worker = async () => {
    for (const [index, item] of queue) {
      if (failed) {
        break;
      }
      try {
        results[index] = await work(item);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  const rejected = settled.find((result) => result.status === "rejected");
  if (rejected) {
    throw rejected.reason;
  }
  return results;
}

/**
 * Runs `work` up to `attempts` times, running it again while `shouldRetry` holds for its result, and returns the last
 * result. `onRetry` sees each result that is retried, with its 1-based attempt number.
 */
export async function retry<T>(
  work: () => Promise<T>,
  options: { attempts: number; shouldRetry: (result: T) => boolean; onRetry?: (result: T, attempt: number) => void },
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const result = await work();
    if (attempt >= options.attempts || !options.shouldRetry(result)) {
      return result;
    }
    options.onRetry?.(result, attempt);
  }
}
