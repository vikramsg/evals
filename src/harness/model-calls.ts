/**
 * Judge and optimizer calls to a model, whichever host answers them. The host OpenCode answers them; `harness/index.ts`
 * opens it.
 */
import type { ModelReport } from "../models.ts";

/** One model call outside a session: the prompt's answer, its cost and its tokens. */
export type ModelCaller = (prompt: string, signal?: AbortSignal) => Promise<ModelReport>;

/** Calls to one model on a host opened for it alone. Dispose it to stop the host. */
export type SingleModelAccess = AsyncDisposable & { call: ModelCaller };
