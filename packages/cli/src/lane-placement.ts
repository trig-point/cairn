import { GEMINI_REFUSED_FAILURE } from "@cairn/sidecar";
import { randomUUID } from "node:crypto";
import { sameManagedRoute, SIGN_IN_START_REFUSALS, type SpawnRelayReply, type SpawnRelayRequest } from "@cairn/contract/fleet";

export type PlacementRequest = Extract<SpawnRelayRequest, { placement: unknown }>;
export type PlacementOffer = NonNullable<PlacementRequest["placement"]["confirmation"]>;

export function lanePlacement(nodeId: string | undefined): PlacementRequest["placement"] {
  const intent = { version: "1" as const, startId: randomUUID() };
  return nodeId === undefined ? { ...intent, mode: "automatic" } : { ...intent, mode: "explicit", nodeId };
}

function checkReplyNode(reply: SpawnRelayReply, nodeId: string): SpawnRelayReply {
  if (reply.outcome === "placement" && reply.status === "confirm") return reply;
  if (("nodeId" in reply && reply.nodeId !== undefined && reply.nodeId !== nodeId)
    || (reply.outcome === "placement" && reply.result !== undefined && reply.result.nodeId !== nodeId)) {
    throw new Error("lane-placement-unexpected-node");
  }
  return reply;
}

export async function readLanePlacement(request: PlacementRequest, send: (request: PlacementRequest) => Promise<SpawnRelayReply>) {
  const { confirmation, ...placement } = request.placement;
  void confirmation;
  const reply = await send({ ...request, placement });
  return request.placement.mode === "explicit" ? checkReplyNode(reply, request.placement.nodeId) : reply;
}

function validOffer(request: PlacementRequest, offer: PlacementOffer | undefined): offer is PlacementOffer {
  return offer !== undefined && offer.startId === request.placement.startId && offer.kind === request.kind
    && (request.placement.mode !== "explicit" || offer.nodeId === request.placement.nodeId);
}

export async function requestLanePlacement(request: PlacementRequest, send: (request: PlacementRequest) => Promise<SpawnRelayReply>,
  confirm: (offer: PlacementOffer, resumeOfferProof: string | undefined) => Promise<SpawnRelayReply>): Promise<SpawnRelayReply> {
  const reply = await readLanePlacement(request, send);
  if (reply.outcome !== "placement" || reply.status !== "confirm") return reply;
  const { offer, resumeOfferProof } = reply;
  if (!validOffer(request, offer) || (request.resumeSessionId === undefined) !== (resumeOfferProof === undefined)) {
    throw new Error("lane-placement-invalid-offer");
  }
  return await confirm(offer, resumeOfferProof);
}

export async function confirmLanePlacement(request: PlacementRequest, offer: PlacementOffer,
  send: (request: PlacementRequest) => Promise<SpawnRelayReply>, resumeOfferProof?: string) {
  return checkReplyNode(await send({ ...request, placement: { ...request.placement, confirmation: offer },
    ...(resumeOfferProof === undefined ? {} : { resumeOfferProof }) }), offer.nodeId);
}

export function confirmedLaneReusable(request: PlacementRequest, offer: PlacementOffer, reply: SpawnRelayReply): boolean {
  if (reply.outcome === "refused") return [GEMINI_REFUSED_FAILURE, "machine-not-connected", "input-overloaded", "source-revoked", "parent-not-found", "mcp-list-unavailable", "codex-version-mismatch", "gemini-model-mismatch", "session-not-found", "stale-fence", "codex-sign-in-expired", "orchestrator-refused", "lane-team-not-connected", "ticket-waits", ...SIGN_IN_START_REFUSALS].includes(reply.code);
  if (reply.outcome !== "placement") return false;
  if (reply.status === "confirm" && validOffer(request, reply.offer)) {
    return reply.offer.nodeId !== offer.nodeId || !sameManagedRoute(reply.offer.route, offer.route);
  }
  return reply.status === "reusable" && reply.message !== undefined && ![
    "Start already pending", "Start already completed", "Lane placement unavailable", "Lane placement disabled",
  ].includes(reply.message);
}

export function replayedLane(reply: SpawnRelayReply): SpawnRelayReply {
  if (reply.outcome !== "placement" || reply.status !== "replay" || reply.result === undefined) return reply;
  const { nodeId, cairnAgentId, agentId, occurrenceId, paneId, trustSeeded, route, modelUnchecked } = reply.result;
  return { relay: 1, outcome: "delivery-unconfirmed", nodeId, agentId: cairnAgentId ?? agentId, occurrenceId, paneId,
    ...(trustSeeded === undefined ? {} : { trustSeeded }), ...(route === undefined ? {} : { route }),
    ...(modelUnchecked === true ? { modelUnchecked: true } : {}) };
}
