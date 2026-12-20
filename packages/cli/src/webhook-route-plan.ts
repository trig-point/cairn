import { webhookSettingsSchema, type CairnConfigInput } from "@cairn/contract/config";

export type WebhookRoute = Readonly<{ hostname: string; port: number }>;
export type WebhookRouteDecision = Readonly<{ route?: WebhookRoute }> | Readonly<{ refused: string }>;
/** The config this install will write, with every loopback port its listeners hold. */
export type FinalListeners = Readonly<{ config: CairnConfigInput; ports: readonly number[] }>;

/**
 * The one decision about the webhook route. Each caller passes what it knows before its first write: the installed
 * hostname, the requested one, and once the install config is planned, the final listeners it will write.
 */
export function planWebhookRoute(input: Readonly<{ installed?: string | undefined; requested?: string | undefined; final?: FinalListeners }>): WebhookRouteDecision {
  if (input.installed !== undefined && input.requested !== input.installed) return { refused: "Webhook hostname cannot change after installation." };
  if (input.requested === undefined || input.final === undefined) return {};
  const settings = webhookSettingsSchema.safeParse(input.final.config.sidecar.webhooks);
  if (!settings.success) return { refused: "Fix sidecar.webhooks in the Cairn config first." };
  if (input.final.ports.includes(settings.data.port)) return { refused: `Webhook port ${settings.data.port} is already used by Cairn.` };
  return { route: { hostname: input.requested, port: settings.data.port } };
}
