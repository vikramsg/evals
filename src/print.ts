import type { Writable } from "node:stream";

/** A printer's stream, its first failure and its last queued write. */
type PrinterState = { stream: Writable; failure: NodeJS.ErrnoException | undefined; written: Promise<void> };

/** Queues `text` on the printer's stream, or drops it once a write has failed. */
function queueWrite(state: PrinterState, text: string): void {
  if (!state.failure) {
    state.written = new Promise((resolve) => {
      state.stream.write(text, (error) => {
        state.failure ??= error ?? undefined;
        resolve();
      });
    });
  }
}

/**
 * Writes lines to `stream` for a reader such as `jq` or `head` on the other end of a pipe, without waiting for it.
 *
 * `print` queues a line and returns at once, so a slow reader never holds up the caller. Once a write fails, later lines
 * are dropped. `flushed` waits for the queued lines and then throws the failure, unless it was EPIPE: the reader closing
 * the pipe early is not an error. A listener stays on `stream` for its lifetime.
 */
export function linePrinter(stream: Writable): { print: (line: string) => void; write: (text: string) => void; flushed: () => Promise<void> } {
  const state: PrinterState = { stream, failure: undefined, written: Promise.resolve() };
  // Node reports a failed write both to the write's callback and as an 'error' event, which ends the process when
  // nothing listens; the event can come before or after the callback.
  stream.on("error", (error) => {
    state.failure ??= error;
  });
  return {
    print: (line) => queueWrite(state, `${line}\n`),
    write: (text) => queueWrite(state, text),
    flushed: async () => {
      // A stream completes writes in order, so the last one settling means all have.
      await state.written;
      if (state.failure && state.failure.code !== "EPIPE") {
        throw state.failure;
      }
    },
  };
}
