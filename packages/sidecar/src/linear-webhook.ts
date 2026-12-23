import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { SourceSnapshot, TrackedItem } from "@cairn/contract/tracked-work";
import { linearUuid } from "./tracked-work-keys.ts";
import type { WebhookReply, WebhookRoute } from "./webhook-listener.ts";
import type { AcceptResult, ProjectHint, WebhookStore } from "./webhook-store.ts";

type Fields = Record<string, unknown>;
/** Names this sender in the route table's path and in its stored receipts. */
const LINEAR_WEBHOOK_SENDER = "linear";
export const LINEAR_WEBHOOK_PATH = `/${LINEAR_WEBHOOK_SENDER}`;
type Members = SourceSnapshot<"membership">["members"];
/** A tracked item with the members of its newest confirmed membership read. */
export type TrackedProject = Readonly<{ item: TrackedItem; members: Members }>;

/** One stored webhook secret and whose deliveries it signs. A vault row names its webhook; a `secretPath` file does not. */
export type WebhookSigner = Readonly<{ connectionId: string; organizationId: string; secret: string; webhookId?: string }>;

const SIGNATURE = /^[0-9a-f]{64}$/iu;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const REPLIES: Readonly<Record<AcceptResult, WebhookReply>> = {
  accepted: { status: 200, reason: "accepted" },
  duplicate: { status: 200, reason: "duplicate" },
  stale: { status: 400, reason: "stale" },
  "delivery-mismatch": { status: 409, reason: "delivery-mismatch" },
  full: { status: 503, reason: "full" },
  busy: { status: 503, reason: "busy" },
};

const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const word = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

function single(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
}

/**
 * The POST /linear route for every stored Linear webhook. A body is read only when exactly one stored secret signed it, and
 * it must come from that secret's workspace; its receipt and the project reads it requests commit together before the reply.
 */
export function linearWebhookRoute(options: Readonly<{
  signers: () => readonly WebhookSigner[];
  /** True while more secrets may still arrive from the vault, so a delivery none of them signed is asked for again. */
  loading?: () => boolean;
  store: WebhookStore;
  tracked: () => readonly TrackedProject[] | undefined;
  /** False once the connection is removed in Settings, which stops its deliveries without a restart; undefined while not known yet. */
  connected?: (connectionId: string) => boolean | undefined;
  now?: () => number;
  /** Runs after an accepted delivery, once its reply has been handed to the listener. */
  onAccepted?: () => void;
}>): WebhookRoute {
  const now = options.now ?? Date.now;
  return (headers, body) => {
    const signature = single(headers, "linear-signature");
    if (signature === undefined || !SIGNATURE.test(signature)) return { status: 401, reason: "bad-signature" };
    const given = Buffer.from(signature, "hex");
    const [signer, another] = options.signers().filter(({ secret }) => timingSafeEqual(given, createHmac("sha256", secret).update(body).digest()));
    if (signer === undefined && options.loading?.() === true) return { status: 503, reason: "webhooks-loading" };
    if (signer === undefined || another !== undefined) return { status: 401, reason: "bad-signature" };
    let event: unknown;
    try { event = JSON.parse(body.toString("utf8")); }
    catch { return { status: 400, reason: "malformed" }; }
    if (!isFields(event) || !isFields(event.data)) return { status: 400, reason: "malformed" };
    if (signer.webhookId !== undefined && (event.organizationId !== signer.organizationId || event.webhookId !== signer.webhookId)) return { status: 401, reason: "wrong-webhook" };
    if (event.organizationId !== signer.organizationId) return { status: 403, reason: "wrong-workspace" };
    const deliveryId = single(headers, "linear-delivery");
    const identity = [event.webhookId, event.type, event.action, event.data.id, event.createdAt].map(word);
    if (deliveryId === undefined || !UUID.test(deliveryId) || identity.includes(undefined) || typeof event.webhookTimestamp !== "number") {
      return { status: 400, reason: "malformed" };
    }
    const known = options.connected === undefined || options.connected(signer.connectionId);
    // Linear retries a 503, so a delivery that arrives before the Settings vault is read is not lost.
    if (known === undefined) return { status: 503, reason: "connections-loading" };
    if (!known) return { status: 404, reason: "connection-unknown" };
    const tracked = options.tracked();
    if (tracked === undefined) return { status: 503, reason: "tracked-work-closed" };
    const hints = linearEventHints(signer.connectionId, event, tracked);
    // A redelivery would have no further effect, so it takes no place among the stored receipts.
    if (hints.length === 0) return { status: 200, reason: "no-tracked-project" };
    const result = options.store.accept({
      sender: LINEAR_WEBHOOK_SENDER,
      eventKey: createHash("sha256").update(JSON.stringify(identity)).digest("hex"),
      deliveryId: deliveryId.toLowerCase(),
      sentAt: event.webhookTimestamp,
      hints,
    }, now());
    if (result === "accepted" && options.onAccepted !== undefined) setImmediate(options.onAccepted);
    return REPLIES[result];
  };
}

/**
 * The tracked projects on this connection a verified event touches. An issue routes to every project whose confirmed
 * membership holds it and to projects it blocks from outside, forcing the blocked members, and to the projects its
 * `projectId` and `updatedFrom.projectId` name; a Project event routes by `data.id`. Project IDs match only as two
 * UUIDs against the item's stored `canonicalProjectId`, so an item not read yet waits for the poll. An attachment forces
 * its issue's link scope. Each project gets at most one hint, keyed by its slug ref.
 */
export function linearEventHints(connectionId: string, event: Fields, tracked: readonly TrackedProject[]): ProjectHint[] {
  const data = isFields(event.data) ? event.data : {};
  const before = isFields(event.updatedFrom) ? event.updatedFrom : {};
  const hints: ProjectHint[] = [];
  for (const { item, members } of tracked) {
    if (item.projectRef.connectionId !== connectionId) continue;
    const holds = (issueId: unknown) => members.some((member) => member.issueRef.externalId === issueId);
    const names = (projectId: unknown) => item.canonicalProjectId !== null && linearUuid(projectId) === item.canonicalProjectId;
    let forcedIssueIds: string[] = [];
    let touched: boolean;
    switch (event.type) {
      case "Issue":
        forcedIssueIds = members.flatMap((member) => member.presence === "present" && !holds(data.id)
          && member.blockedBy.some((blocker) => blocker.issueRef.externalId === data.id) ? [member.issueRef.externalId] : []);
        touched = holds(data.id) || forcedIssueIds.length > 0 || names(data.projectId) || names(before.projectId);
        break;
      case "Project":
        touched = names(data.id);
        break;
      case "Attachment":
        touched = word(data.issueId) !== undefined && holds(data.issueId);
        if (touched) forcedIssueIds = [String(data.issueId)];
        break;
      default:
        touched = false;
    }
    if (touched) hints.push({ projectRef: item.projectRef, forcedIssueIds });
  }
  return hints;
}
