import { z } from "zod";

export const LINEAR_CONNECTIONS_PATH = "/settings/linear-connections";
/** The Linear section's address on the Settings page. */
export const LINEAR_ACCESS_SECTION_ID = "linear-access";

/** The workspace segment of linear.app URLs, as the host config's `workspace` takes it. */
export const LINEAR_WORKSPACE_PATTERN = /^[a-z0-9][a-z0-9-]*$/u;
/** The longest connection name, the host config's limit on a connection key. */
export const LINEAR_CONNECTION_NAME_MAX = 200;
export const LINEAR_WORKSPACE_MAX = 64;
export const LINEAR_KEY_MAX = 512;

/** The validation rule for a Linear key from a key file, the vault or a Settings change: non-empty, no whitespace. */
export function isLinearKey(value: string): boolean {
  return value !== "" && !/\s/u.test(value);
}

const trimmed = (value: string) => value === value.trim();

/** Untrimmed names and workspaces are refused rather than rewritten. */
export const linearConnectionNameSchema = z.string().min(1).max(LINEAR_CONNECTION_NAME_MAX).refine(trimmed);
export const linearWorkspaceSchema = z.string().max(LINEAR_WORKSPACE_MAX).regex(LINEAR_WORKSPACE_PATTERN);
export const linearKeySchema = z.string().max(LINEAR_KEY_MAX).refine(isLinearKey);

export const linearConnectionChangeSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("add"), name: linearConnectionNameSchema, workspace: linearWorkspaceSchema, key: linearKeySchema }).strict(),
  z.object({ operation: z.literal("replace"), name: linearConnectionNameSchema, key: linearKeySchema }).strict(),
  z.object({ operation: z.literal("remove"), name: linearConnectionNameSchema }).strict(),
  z.object({ operation: z.literal("webhook"), name: linearConnectionNameSchema }).strict(),
]);
export type LinearConnectionChange = z.infer<typeof linearConnectionChangeSchema>;

/** `unknown` until Linear has answered whether the stored webhook is on. */
const linearWebhookStateSchema = z.enum(["none", "on", "paused", "unknown"]);
export type LinearWebhookState = z.infer<typeof linearWebhookStateSchema>;

/** A config row has no workspace when the config names none, and is never checked by Settings. */
export const linearConnectionRowSchema = z.object({
  name: linearConnectionNameSchema,
  workspace: linearWorkspaceSchema.nullable(),
  source: z.enum(["settings", "config"]),
  checkedAt: z.string().datetime().nullable(),
  /** Null when Cairn does not set up a webhook for this row: a host without webhook settings, or a row the host config overrides. */
  webhook: linearWebhookStateSchema.nullable(),
}).strict();
export type LinearConnectionRow = z.infer<typeof linearConnectionRowSchema>;

/** `writable` is false where the host has no credential vault. */
export const linearConnectionsResponseSchema = z.object({
  rows: z.array(linearConnectionRowSchema), writable: z.boolean(), notice: z.enum(["Already set up", "Webhook not deleted in Linear"]).optional(),
}).strict();
export type LinearConnectionsResponse = z.infer<typeof linearConnectionsResponseSchema>;

export const LINEAR_VAULT_MAX_ROWS = 20;
/** The host's Linear vault: only rows whose key Linear confirmed for that workspace, so each has an organization and a check time. */
export const linearVaultRowsSchema = z.array(z.object({
  name: linearConnectionNameSchema,
  workspace: linearWorkspaceSchema,
  organizationId: z.string().uuid(),
  key: linearKeySchema,
  generation: z.string().uuid(),
  checkedAt: z.string().datetime(),
}).strict()).max(LINEAR_VAULT_MAX_ROWS)
  .refine((rows) => new Set(rows.map((row) => row.name)).size === rows.length && new Set(rows.map((row) => row.workspace)).size === rows.length);
export type LinearVaultRows = z.infer<typeof linearVaultRowsSchema>;

const linearWebhookRowSchema = z.object({
  organizationId: z.string().uuid(),
  workspace: linearWorkspaceSchema,
  webhookId: z.string().uuid(),
  secret: z.string().regex(/^[0-9a-f]{64}$/u),
  createdAt: z.string().datetime(),
}).strict();
export type LinearWebhookRow = z.infer<typeof linearWebhookRowSchema>;

/**
 * The host's webhook vault: the active webhook of each organization, and cleanup rows, without a secret, for webhooks
 * still to delete in Linear. A cleanup row may stand beside its organization's new active row.
 */
export const linearWebhookRowsSchema = z.array(z.union([linearWebhookRowSchema, linearWebhookRowSchema.pick({ organizationId: true, webhookId: true }).strict()]))
  .max(LINEAR_VAULT_MAX_ROWS)
  .refine((rows) => {
    const active = rows.filter((row) => "secret" in row);
    return new Set(rows.map((row) => row.webhookId)).size === rows.length && new Set(active.map((row) => row.organizationId)).size === active.length;
  });
export type LinearWebhookRows = z.infer<typeof linearWebhookRowsSchema>;
