import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { randomBytes, randomUUID } from "node:crypto";
import type { LinearConnectionsResponse } from "@cairn/contract";
import { WEBHOOK_PROBE_HEADER, type LinearWebhookRegistry } from "./linear-webhook-registry.ts";
import { linearUuid } from "./tracked-work-keys.ts";
import { REQUEST_TIMEOUT_MS } from "./tracked-work-limits.ts";
import { LinearDriver, type LinearAnswer, type Transport } from "./tracked-work-linear.ts";

export type Refusal = Readonly<{ code: number; error: string }>;

const VIEWER = "query SettingsWebhookAdmin { viewer { admin organization { id urlKey } } }";
const WEBHOOK = "query SettingsWebhook($id: String!) { webhook(id: $id) { url enabled archivedAt } }";
const WEBHOOKS = "query SettingsWebhooks($after: String) { webhooks(first: 250, after: $after) { nodes { id url } pageInfo { hasNextPage endCursor } } }";
const CREATE = "mutation SettingsWebhookCreate($input: WebhookCreateInput!) { webhookCreate(input: $input) { success webhook { id enabled } } }";
const DELETE = "mutation SettingsWebhookDelete($id: String!) { webhookDelete(id: $id) { success } }";
const RESOURCE_TYPES = ["Issue", "IssueLabel", "Attachment", "Project"];
/** Far more webhooks than a workspace holds; a longer list is refused rather than read in part. */
const LIST_PAGES_MAX = 10;

const UNREADABLE: Refusal = { code: 502, error: "Linear did not answer" };
const LAPSED: Refusal = { code: 403, error: "Operator sign-in required" };

const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? value as Record<string, unknown> : {});

function refusalOf(answer: LinearAnswer): Refusal {
  if (answer.kind === "refused") return { code: 422, error: "Linear refused this key" };
  return answer.kind === "unsent" ? { code: 503, error: "Linear request limit reached" } : UNREADABLE;
}

/** Why Linear may still have this webhook, or undefined once it is gone. Sent to its own time limit, whatever the client does. */
async function deleteWebhook(transport: Transport, key: string, webhookId: string): Promise<string | undefined> {
  const answer = await LinearDriver.ask(transport, key, new AbortController().signal, DELETE, { id: webhookId }, { alias: "webhookDelete", entity: "Webhook" });
  if (answer.kind === "missing" || (answer.kind === "answered" && answer.fields.success === true)) return undefined;
  return "reason" in answer ? answer.reason : answer.kind === "refused" ? "key refused" : "not confirmed";
}

/** The IDs of the workspace's webhooks at this address, or why the whole list could not be read. */
async function webhooksAt(address: string, ask: (after: string | null) => Promise<LinearAnswer>): Promise<readonly string[] | Refusal> {
  const found: string[] = [];
  let after: string | null = null;
  for (let page = 0; page < LIST_PAGES_MAX; page += 1) {
    const answer = await ask(after);
    if (answer.kind !== "answered") return refusalOf(answer);
    const { nodes, pageInfo } = answer.fields;
    if (!Array.isArray(nodes)) return UNREADABLE;
    for (const { id, url } of nodes.map(record)) {
      if (url !== address) continue;
      const webhookId = linearUuid(id);
      if (webhookId === undefined) return UNREADABLE;
      found.push(webhookId);
    }
    const { hasNextPage, endCursor } = record(pageInfo);
    if (hasNextPage === false) return found;
    if (typeof endCursor !== "string") return UNREADABLE;
    after = endCursor;
  }
  return UNREADABLE;
}

type Setup = Readonly<{
  registry: LinearWebhookRegistry;
  transport: Transport;
  key: string;
  workspace: string;
  /** The organization a Settings row was confirmed for; a config connection names only its workspace. */
  confirmed: string | undefined;
  address: string;
  /** Whether the host config already holds this organization's webhook secret. */
  inConfig: (organizationId: string) => boolean;
  live: () => boolean;
  signal: AbortSignal;
  now: () => Date;
  /** Told the new secret before it is used, so the route can keep it out of every reply. */
  onSecret: (secret: string) => void;
}>;
type Outcome = Refusal | Pick<LinearConnectionsResponse, "notice">;

const readWebhook = ({ transport, key }: Setup, id: string, signal: AbortSignal) => LinearDriver.ask(transport, key, signal, WEBHOOK, { id }, { alias: "webhook", entity: "Webhook" });

/** Records whether the webhook is on when it stands at our address; false when it does not. */
function standing({ registry, address }: Setup, webhookId: string, answer: LinearAnswer): boolean {
  if (answer.kind !== "answered" || answer.fields.url !== address || answer.fields.archivedAt != null || typeof answer.fields.enabled !== "boolean") return false;
  registry.mark(webhookId, answer.fields.enabled);
  return true;
}

/** The workspace's organization, once Linear confirms this is an admin's key for it. */
async function confirmOrganization({ transport, key, signal, workspace, confirmed, inConfig }: Setup): Promise<string | Refusal> {
  const viewer = await LinearDriver.ask(transport, key, signal, VIEWER, {}, { alias: "viewer", entity: "User" });
  if (viewer.kind !== "answered") return refusalOf(viewer);
  const organization = record(viewer.fields.organization);
  const organizationId = linearUuid(organization.id);
  if (organizationId === undefined) return UNREADABLE;
  if (organization.urlKey !== workspace || (confirmed ?? organizationId) !== organizationId) return { code: 422, error: "This key is for another Linear workspace" };
  if (viewer.fields.admin !== true) return { code: 422, error: "Use a Linear admin's key" };
  return inConfig(organizationId) ? { code: 409, error: "This webhook is set in the host config" } : organizationId;
}

/** Why the address cannot be given to Linear: this process did not answer there, or Linear has a webhook there that Cairn never recorded. */
async function checkAddress({ registry, transport, key, signal, address }: Setup, recorded: readonly string[]): Promise<Refusal | undefined> {
  const reached = await registry.reached(async (nonce) => {
    const reply = await transport.fetch(address, { method: "POST", headers: { [WEBHOOK_PROBE_HEADER]: nonce }, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) });
    await reply.body?.cancel();
    return reply.status;
  });
  if (!reached) return { code: 502, error: "Webhook address is not reachable" };
  const found = await webhooksAt(address, (after) => LinearDriver.ask(transport, key, signal, WEBHOOKS, { after }, { alias: "webhooks", entity: "Webhook" }));
  if ("error" in found) return found;
  const foreign = found.find((id) => !recorded.includes(id));
  return foreign === undefined ? undefined : { code: 409, error: `Linear already has webhook ${foreign} at this address` };
}

/** Saves a new webhook in place of the organization's rows, then asks Linear once to create it. */
async function createWebhook(setup: Setup, organizationId: string, webhookId: string): Promise<Outcome> {
  const { registry, transport, key, workspace, address, live } = setup;
  const secret = randomBytes(32).toString("hex");
  setup.onSecret(secret);
  const unsaved = await registry.save((rows) => (live()
    ? [...rows.filter((row) => row.organizationId !== organizationId), { organizationId, workspace, webhookId, secret, createdAt: setup.now().toISOString() }]
    : undefined));
  if (unsaved !== undefined) return live() ? { code: 503, error: unsaved } : LAPSED;
  const sent = new AbortController().signal;
  const created = await LinearDriver.ask(transport, key, sent, CREATE,
    { input: { id: webhookId, url: address, allPublicTeams: true, resourceTypes: RESOURCE_TYPES, secret, label: PRODUCT_NAME } }, { alias: "webhookCreate", entity: "Webhook" });
  if (created.kind === "unsent" || created.kind === "refused") {
    await registry.save((rows) => rows.filter((row) => row.webhookId !== webhookId));
    return refusalOf(created);
  }
  const webhook = created.kind === "answered" && created.fields.success === true ? record(created.fields.webhook) : {};
  if (webhook.id === webhookId && typeof webhook.enabled === "boolean") {
    registry.mark(webhookId, webhook.enabled);
    return {};
  }
  const settled = await readWebhook(setup, webhookId, sent);
  if (standing(setup, webhookId, settled)) return {};
  if (settled.kind !== "missing") return { code: 502, error: "Linear did not confirm the webhook" };
  // The ID stays, without its secret: a create that Linear finishes late is then deleted by the next setup.
  await registry.save((rows) => rows.map((row) => (row.webhookId === webhookId ? { organizationId, webhookId } : row)));
  return { code: 502, error: "Linear did not create the webhook" };
}

/**
 * Makes sure the connection's workspace has one webhook at `address` whose secret this host holds. The secret is saved
 * and checks deliveries before Linear is asked to create, so a stop at any point leaves only webhooks with a stored ID.
 */
export async function setUpLinearWebhook(setup: Setup): Promise<Outcome> {
  const { registry, transport, key, live, signal } = setup;
  const organizationId = await confirmOrganization(setup);
  if (typeof organizationId !== "string") return organizationId;
  let recorded = registry.rowsOf(organizationId).map((row) => row.webhookId);
  const active = registry.rowsOf(organizationId).find((row) => "secret" in row)?.webhookId;
  if (active !== undefined) {
    const current = await readWebhook(setup, active, signal);
    if (current.kind !== "answered" && current.kind !== "missing") return refusalOf(current);
    if (standing(setup, active, current) && registry.signers().some(({ webhookId }) => webhookId === active)) return { notice: "Already set up" };
    if (current.kind === "missing") recorded = recorded.filter((webhookId) => webhookId !== active);
  }
  const blocked = await checkAddress(setup, recorded);
  if (blocked !== undefined) return blocked;
  for (const webhookId of recorded) {
    if (!live()) return LAPSED;
    if (await deleteWebhook(transport, key, webhookId) !== undefined) return { code: 502, error: "Linear did not delete the old webhook" };
  }
  const webhookId = randomUUID();
  return registry.creating(webhookId, () => createWebhook(setup, organizationId, webhookId));
}

/** Drops the webhook's secret, then asks Linear once to delete it. False when Linear may still have it; its ID then stays stored. */
export async function retireLinearWebhook(
  registry: LinearWebhookRegistry, transport: Transport, key: string, { organizationId, webhookId }: Readonly<{ organizationId: string; webhookId: string }>, diagnostics: (message: unknown) => void,
): Promise<boolean> {
  const secretKept = await registry.save((rows) => rows.map((row) => (row.webhookId === webhookId ? { organizationId, webhookId } : row)));
  const failure = await deleteWebhook(transport, key, webhookId);
  if (failure !== undefined) diagnostics(`Linear webhook ${webhookId} was not deleted in Linear: ${failure}.`);
  const unsaved = failure === undefined ? await registry.save((rows) => rows.filter((row) => row.webhookId !== webhookId)) : secretKept;
  if (unsaved !== undefined) diagnostics(`Linear webhook ${webhookId} is still in the credential store: ${unsaved}.`);
  return failure === undefined;
}
