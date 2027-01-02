import type { AgentPreviousConversationResultMessage, ErrorMessage } from "@cairn/contract";
import type { FeedConsumer } from "./feed/index.ts";
import type { DirectPredecessorResult } from "./harness-successors.ts";
import { isCurrentLane } from "./operator-asks.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import type { AgentRoleRef, SenderIdentityStore } from "./sender-identity.ts";
import type { SessionTranscriptReader } from "./transcript/index.ts";

type Result = AgentPreviousConversationResultMessage["result"];
const fail = (code: Extract<Result, { kind: "error" }>["code"], detail: string): Result => ({ kind: "error", code, detail });
const visibilityError = (hidden: boolean | undefined): Result | undefined => hidden === false ? undefined
  : hidden === undefined ? fail("visibility-unreadable", "Could not verify whether the previous conversation is operator-only.")
  : fail("operator-only", "Only the operator may see the previous conversation.");
function readerRefusal(error: ErrorMessage): Result {
  if (error.code === "machine-not-connected") return fail("machine-not-connected", "The previous agent's machine is not connected.");
  if (error.code === "not-found") return fail("not-found", "The previous conversation was not found.");
  return fail("reader-unavailable", error.code === "transcript-refused" && error.transcriptRefusal === "cursor-stale" ? "The cursor is not valid for the previous conversation."
    : error.code === "reply-over-cap" ? "The previous conversation page exceeded the reply limit."
    : error.code === "feed-unavailable" ? "The previous conversation read was not confirmed." : "The machine's transcript reader cannot serve the previous conversation.");
}
export function previousConversationDisposition(options: Readonly<{
  feed: Pick<FeedConsumer, "getRoster">; identities: Pick<SenderIdentityStore, "resolvePaneIdentity" | "alternateRef">;
  directPredecessor: (references: readonly AgentRoleRef[]) => DirectPredecessorResult;
  isHiddenNow: (nodeId: string, sessionId: string, agentId: string) => boolean | undefined;
  reader: Pick<SessionTranscriptReader, "readRecorded">; diagnostics: (error: unknown) => void;
}>): RouterDispositionTable["agent.previous-conversation.request"] & { kind: "handler" } {
  return { kind: "handler", async handle(message, context: RouterHandlerContext) {
    const send = (result: Result): void => { if (context.revoked?.aborted !== true) context.send({ type: "agent.previous-conversation.result", requestId: message.requestId, result }); };
    try {
      const node = context.laneNodeId;
      if (node === undefined || !isCurrentLane(context)) return send(fail("unauthenticated", "Current lane credential required."));
      const roster = options.feed.getRoster({ completedOnly: true });
      if (roster.some(entry => entry.nodeId === node && entry.message.paneId === message.paneId && (entry.message.cairnAgentIdStatus === "unproven" || entry.message.cairnAgentIdStatus === "store-unreadable"))) return send(fail("identity-unproven", "Your agent identity could not be proven."));
      const caller = options.identities.resolvePaneIdentity(node, message.paneId, roster);
      if (caller === undefined) return send(fail("caller-not-live", "Your pane does not hold a live registered agent."));
      const alternate = options.identities.alternateRef(caller.ref, roster);
      const found = options.directPredecessor(alternate === undefined ? [caller.ref] : [caller.ref, alternate]);
      if (found.kind !== "found") return send(found.kind === "unreadable" ? fail("record-unreadable", "The takeover record could not be read.") : fail("no-predecessor", "You did not take over from another agent."));
      if (found.operatorOnly) return send(fail("operator-only", "Only the operator may see the previous conversation."));
      const beforeHidden = visibilityError(options.isHiddenNow(found.nodeId, found.sessionId, found.agentId));
      if (beforeHidden !== undefined) return send(beforeHidden);
      const reply = await options.reader.readRecorded({ type: "transcript.read", requestId: message.requestId, nodeId: found.nodeId, sessionId: found.sessionId, vendor: found.vendor, direction: "before", limit: 50, ...(message.cursor === undefined ? {} : { cursor: message.cursor }) }, context, found.handedOverAt);
      if (!isCurrentLane(context)) return send(fail("unauthenticated", "Current lane credential required."));
      const afterHidden = visibilityError(options.isHiddenNow(found.nodeId, found.sessionId, found.agentId));
      if (afterHidden !== undefined) return send(afterHidden);
      send(reply.type === "error" ? readerRefusal(reply) : { kind: "page", items: reply.items, cursor: reply.cursor, reachedEnd: reply.reachedEnd });
    } catch (error: unknown) {
      options.diagnostics(error);
      send(fail("reader-unavailable", "The previous conversation could not be read."));
    }
  } };
}
