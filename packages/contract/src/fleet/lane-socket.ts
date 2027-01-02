import type { ClientMessageType } from "../generated/types.ts";

/**
 * The uplink path a lane dials to message agents on any machine, authenticated by its machine's
 * admitted credential (CAI-3275). The match is exact: a query, a trailing slash or an encoding is
 * another path.
 */
export const LANE_UPLINK_PATH = "/lane";
export const LANE_PROFILE_SUBPROTOCOL = "cairn.profile.v1";
export const MAX_PROFILE_FRAME_BYTES = 4 * 1024 * 1024;

/** Everything a lane socket may send after its hello; anything else is refused as unauthorized. */
export const LANE_MESSAGE_TYPES: ReadonlySet<ClientMessageType> = new Set<ClientMessageType>([
  "agent.feed.subscribe",
  "agent.kill",
  "agent.command.request",
  // Who may write to whom is decided from the pane and the fleet (CAI-7657).
  "agent.message.request",
  // Gated like the web's picker: a current machine credential and the child's lease (CAI-5905).
  "agent.parent.set",
  // The not-back list and a dismiss, for whoever may release a stuck start.
  "agent.restarts.request",
  "lane.copies.request",
  // Writes the lane's ticket record and never its pane, so it needs the machine credential and no lease.
  "agent.ticket.set",
  "agent.spawn",
  "agent.spawn.managed",
  "agent.spawn.release",
  "agent.spawn.stuck.list",
  "corpus.discard",
  "corpus.inbox",
  "corpus.promote",
  "fleet.health.get",
  "lease.claim",
  "transcript.read",
  "session.prompt",
  "report.status.get",
  "lease.release",
  "profile.read",
  "profile.propose",
  "usage.get",
  "operator.ask.request",
  "operator.ruling.request",
  "director.inbox.request",
  "agent.inbox.request",
  "agent.previous-conversation.request",
  "fleet-agents-request",
  // Each agent reaches only its own changes; the host takes the owner from the pane.
  "workflow-change.request",
  "design-decision.request",
  // Anybody may ask; it only reads.
  "receipt-check.request",
  // Anybody may read; the host works out from the pane who may name whom.
  "pull-request-agent.find",
  "pull-request-agent.request",
  // Their handlers accept only the director named on the Operator asks page.
  "director.startup-asks.request",
  "tracked-work.lifted-stops.get",
  "tracked-work.director.request",
  // A change is the named director's only; the list holds no key and names no pane.
  "director.gateway.request",
  "lane-model-settings.request",
  "review-model-settings.request",
  // The gateway move program's question: a state and fixed words.
  "gateway.pause.request",
  // The gateway move's lists: who is busy, and who a person has to look at afterwards.
  "gateway.move.agents.request",
  // The named director's only; it names the caller's pane and the target.
  "director.role.request",
  "director.pane-size.request",
  // The named director's only; it names the caller's pane and the crew.
  "director.crew.request",
  // The host records a rename only after GitHub confirms it.
  "repository.rename.request",
  "tracked-work.page.get",
  "tracked-work.summary.get",
  "tracked-work.slice.get",
  "tracked-work.may-start.get",
  "tracked-work.pull-request.get",
  "tracked-work.pull-request.merge-check",
]);

/** The suffix the plane adds to a lane's prompt, so the target sees which machine sent it. */
export function laneSenderSuffix(nodeId: string): string {
  return ` [from ${nodeId}]`;
}

export function withLaneSender(prompt: string, nodeId: string): string {
  return `${prompt}${laneSenderSuffix(nodeId)}`;
}
