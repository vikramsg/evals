/** How OpenCode's client names a model, and how reports record it. */
import type { Model, ModelRef } from "../../models.ts";

/** A model as OpenCode's client takes it, without an absent variant. */
export const clientModel = ({ providerID, id, variant }: Model) => ({ providerID, id, ...(variant !== undefined && { variant }) });

/** A model as reports record it, with `default` for an absent variant. */
export const modelRef = ({ providerID, id, variant }: { providerID: string; id: string; variant?: string | undefined }): ModelRef => ({ providerID, id, variant: variant ?? "default" });
