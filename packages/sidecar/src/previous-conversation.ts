import type { AgentPreviousConversationResultMessage, ErrorMessage } from "@cairn/contract";
import type { FeedConsumer } from "./feed/index.ts";
import type { DirectPredecessorResult } from "./harness-successors.ts";
import { isCurrentLane } from "./operator-asks.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import type { AgentRoleRef, SenderIdentityStore } from "./sender-identity.ts";
import type { SessionTranscriptReader } from "./transcript/index.ts";

const PAGE_LIMIT = 50;
type Result = AgentPreviousConversationResultMessage["result"];
type Refusal = Extract<Result, { kind: "error" }>;
const fail = (code: Refusal["code"], detail: string): Refusal => ({ kind: "error", code, detail });

function readerRefusal(error: ErrorMessage): Refusal {
  if (error.code === "machine-not-connected") return fail("machine-not-connected", "The previous agent's machine is not connected.");
  if (error.code === "not-found") return fail("not-found", "The previous conversation was not found.");
  if (error.code === "transcript-refused" && error.transcriptRefusal === "cursor-stale") return fail("reader-unavailable", "The cursor is not valid for the previous conversation.");
  if (error.code === "reply-over-cap") return fail("reader-unavailable", "The previous conversation page exceeded the reply limit.");
  if (error.code === "feed-unavailable") return fail("reader-unavailable", "The previous conversation read was not confirmed.");
  return fail("reader-unavailable", "The machine's transcript reader cannot serve the previous conversation.");
}

export function previousConversationDisposition(options: Readonly<{
  feed: Pick<FeedConsumer, "getRoster">;
  identities: Pick<SenderIdentityStore, "resolvePaneIdentity" | "alternateRef">;
  directPredecessor: (references: readonly AgentRoleRef[]) => DirectPredecessorResult;
  isHiddenNow: (nodeId: string, sessionId: string, agentId: string) => boolean | undefined;
  reader: Pick<SessionTranscriptReader, "readRecorded">;
  diagnostics: (error: unknown) => void;
}>): RouterDispositionTable["agent.previous-conversation.request"] & { kind: "handler" } {
  return { kind: "handler", async handle(message, context: RouterHandlerContext) {
    const send = (result: Result): void => {
      if (context.revoked?.aborted !== true) context.send({ type: "agent.previous-conversation.result", requestId: message.requestId, result });
    };
    try {
      const node = context.laneNodeId;
      if (node === undefined || !isCurrentLane(context)) return send(fail("unauthenticated", "Current lane credential required."));
      const roster = options.feed.getRoster({ completedOnly: true });
      const caller = options.identities.resolvePaneIdentity(node, message.paneId, roster);
      if (caller === undefined) return send(fail("caller-not-live", "Your pane does not hold a live registered agent."));
      const alternate = options.identities.alternateRef(caller.ref, roster);
      const found = options.directPredecessor(alternate === undefined ? [caller.ref] : [caller.ref, alternate]);
      if (found.kind === "unreadable") return send(fail("record-unreadable", "The takeover record could not be read."));
      if (found.kind === "none") return send(fail("no-predecessor", "You did not take over from another agent."));
      if (found.operatorOnly) return send(fail("operator-only", "Only the operator may see the previous conversation."));
      const hidden = options.isHiddenNow(found.nodeId, found.sessionId, found.agentId);
      if (hidden === undefined) return send(fail("visibility-unreadable", "Could not verify whether the previous conversation is operator-only."));
      if (hidden) return send(fail("operator-only", "Only the operator may see the previous conversation."));
      const reply = await options.reader.readRecorded({
        type: "transcript.read", requestId: message.requestId, nodeId: found.nodeId, sessionId: found.sessionId,
        vendor: found.vendor, direction: "before", limit: PAGE_LIMIT, ...(message.cursor === undefined ? {} : { cursor: message.cursor }),
      }, context);
      send(reply.type === "error" ? readerRefusal(reply) : { kind: "page", items: reply.items, cursor: reply.cursor, reachedEnd: reply.reachedEnd });
    } catch (error: unknown) {
      options.diagnostics(error);
      send(fail("reader-unavailable", "The previous conversation could not be read."));
    }
  } };
}
