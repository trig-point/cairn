import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { SourceSnapshot, TrackedItem } from "@cairn/contract/tracked-work";
import { linearUuid } from "./tracked-work-keys.ts";
import type { WebhookReply, WebhookRoute } from "./webhook-listener.ts";
import type { AcceptResult, ProjectHint, WebhookStore } from "./webhook-store.ts";

type Fields = Record<string, unknown>;
/** Names this sender in the route table's path and in its stored receipts. */
export const LINEAR_WEBHOOK_SENDER = "linear";
type Members = SourceSnapshot<"membership">["members"];
/** A tracked item with the members of its newest confirmed membership read. */
export type TrackedProject = Readonly<{ item: TrackedItem; members: Members }>;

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
 * The POST /linear route for one Linear connection. Only a body signed with the subscription's secret and sent from the
 * configured workspace is read; its accepted receipt and the project reads it requests commit together before the reply.
 */
export function linearWebhookRoute(options: Readonly<{
  connectionId: string;
  organizationId: string;
  secret: string;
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
    const expected = createHmac("sha256", options.secret).update(body).digest();
    const given = Buffer.from(signature ?? "", "hex");
    if (given.length !== expected.length || given.toString("hex") !== signature?.toLowerCase() || !timingSafeEqual(given, expected)) {
      return { status: 401, reason: "bad-signature" };
    }
    let event: unknown;
    try { event = JSON.parse(body.toString("utf8")); }
    catch { return { status: 400, reason: "malformed" }; }
    if (!isFields(event) || !isFields(event.data)) return { status: 400, reason: "malformed" };
    if (event.organizationId !== options.organizationId) return { status: 403, reason: "wrong-workspace" };
    const deliveryId = single(headers, "linear-delivery");
    const identity = [event.webhookId, event.type, event.action, event.data.id, event.createdAt].map(word);
    if (deliveryId === undefined || !UUID.test(deliveryId) || identity.includes(undefined) || typeof event.webhookTimestamp !== "number") {
      return { status: 400, reason: "malformed" };
    }
    const known = options.connected === undefined || options.connected(options.connectionId);
    // Linear retries a 503, so a delivery that arrives before the Settings vault is read is not lost.
    if (known === undefined) return { status: 503, reason: "connections-loading" };
    if (!known) return { status: 404, reason: "connection-unknown" };
    const tracked = options.tracked();
    if (tracked === undefined) return { status: 503, reason: "tracked-work-closed" };
    const result = options.store.accept({
      sender: LINEAR_WEBHOOK_SENDER,
      eventKey: createHash("sha256").update(JSON.stringify(identity)).digest("hex"),
      deliveryId: deliveryId.toLowerCase(),
      sentAt: event.webhookTimestamp,
      hints: linearEventHints(options.connectionId, event, tracked),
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
