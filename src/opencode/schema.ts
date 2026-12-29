/** The private request file the host sends to one sandboxed session runner, and the credentials it can carry. */
import { z } from "zod";
import { Model, PermissionRule, SeedTurn, StopCondition } from "../models.ts";
import type { ModelRef } from "../models.ts";

// Present on every value, so it passes as is to OpenCode, whose metadata may be absent but never undefined.
const Metadata = z.record(z.string(), z.json()).default({});
const KeyValue = z.object({ type: z.literal("key"), key: z.string().min(1), metadata: Metadata });
const OAuthValue = z.object({ type: z.literal("oauth"), methodID: z.string(), refresh: z.string(), access: z.string(), expires: z.number(), metadata: Metadata });
const ExternalValue = z.object({ type: z.literal("external"), methodID: z.string(), metadata: Metadata });

/** One credential OpenCode stores for a provider's integration, as `opencode auth export <providerID>` prints it. */
export const StoredCredential = z.object({
  integrationID: z.string().min(1),
  label: z.string().optional(),
  active: z.boolean(),
  value: z.discriminatedUnion("type", [KeyValue, OAuthValue, ExternalValue]),
});
export type StoredCredential = z.infer<typeof StoredCredential>;

/** A credential a sandboxed session signs in with: an API key, never an OAuth sign-in or one an external program holds. */
export const LaunchCredential = z.strictObject({ integrationID: z.string().min(1), value: KeyValue });
export type LaunchCredential = z.infer<typeof LaunchCredential>;

const LaunchConfig = z.record(z.string(), z.json());

/**
 * How the runner signs in. `configured`: OpenCode's config for the provider, and the API key OpenCode stores for it.
 * `subscription`: Claude Code's token and executable for the `claude-agent` provider.
 */
export const SessionLaunchRequest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("configured"), model: Model, config: LaunchConfig, credential: LaunchCredential }),
  z.strictObject({ kind: z.literal("subscription"), model: Model.extend({ providerID: z.literal("claude-agent") }), config: LaunchConfig, token: z.string().min(1), executable: z.string().min(1) }),
]);
export type SessionLaunchRequest = z.infer<typeof SessionLaunchRequest>;

/** A model as OpenCode's client takes it, without an absent variant. */
export const clientModel = ({ providerID, id, variant }: Model) => ({ providerID, id, ...(variant !== undefined && { variant }) });

/** A model as reports record it, with `default` for an absent variant. */
export const modelRef = ({ providerID, id, variant }: { providerID: string; id: string; variant?: string | undefined }): ModelRef => ({ providerID, id, variant: variant ?? "default" });

/** Private request file sent from the host to one sandboxed session runner. */
export const SessionRequest = z.strictObject({
  workspace: z.string(),
  state: z.string(),
  launch: SessionLaunchRequest,
  agent: z.string(),
  permissions: z.array(PermissionRule),
  seed: z.array(SeedTurn),
  prompt: z.string(),
  stopCondition: StopCondition,
});
export type SessionRequest = z.infer<typeof SessionRequest>;
