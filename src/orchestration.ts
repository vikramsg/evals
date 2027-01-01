/**
 * How a command schedules paid work: a spending limit that stops admitting new work, a cap on work in flight, and a
 * bounded retry.
 */
import pLimit from "p-limit";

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

/** Work shared by many callers, at most a fixed number at a time. */
export type WorkPool = {
  /**
   * Runs `work` once a slot is free, in the order it was given. Once the pool is closed, work that has not started
   * rejects with the reason it was closed, without running.
   */
  run: <R>(work: () => Promise<R>) => Promise<R>;
  /** Stops starting work; work already running finishes. The first reason is kept. */
  close: (reason: unknown) => void;
};

/** A pool that runs at most `concurrency` works at once, and closes itself when any of them rejects. */
export function workPool(concurrency: number): WorkPool {
  const limit = pLimit(concurrency);
  const state: { closed?: { reason: unknown } } = {};
  const pool: WorkPool = {
    close(reason) {
      state.closed ??= { reason };
    },
    run(work) {
      return limit(async () => {
        if (state.closed) {
          throw state.closed.reason;
        }
        try {
          return await work();
        } catch (error) {
          pool.close(error);
          throw error;
        }
      });
    },
  };
  return pool;
}

/** Waits for every promise to settle, then rejects with the first rejection in their order, or resolves all values. */
export async function settleAll<T>(work: ReadonlyArray<Promise<T>>): Promise<Array<T>> {
  const settled = await Promise.allSettled(work);
  const rejected = settled.find((result) => result.status === "rejected");
  if (rejected) {
    throw rejected.reason;
  }
  return settled.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
}

/**
 * Runs `work` on at most `concurrency` items at a time and returns the results in the items' order. After a failure no
 * new item starts, and it rejects once the running ones end.
 */
export async function mapConcurrently<T, R>(items: ReadonlyArray<T>, concurrency: number, work: (item: T) => Promise<R>): Promise<Array<R>> {
  const pool = workPool(concurrency);
  return settleAll(items.map((item) => pool.run(() => work(item))));
}

/**
 * Runs `work` up to `attempts` times, running it again while `shouldRetry` holds for its result, and returns the last
 * result. `onRetry` sees each result that is retried.
 */
export async function retry<T>(
  work: () => Promise<T>,
  options: { attempts: number; shouldRetry: (result: T) => boolean; onRetry?: (result: T) => void },
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const result = await work();
    if (attempt >= options.attempts || !options.shouldRetry(result)) {
      return result;
    }
    options.onRetry?.(result);
  }
}
