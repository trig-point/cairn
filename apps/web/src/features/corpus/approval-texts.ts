import type { PublishApprovalReading } from "../transport/publish-approval.ts";
import type { CorpusInboxListingState } from "./inbox-state.ts";

export function emptyInboxText(reading: PublishApprovalReading): string {
  if (reading.kind !== "ready" && reading.kind !== "saving") return "Nothing waits.";
  return reading.approvalRequired || reading.unproved !== undefined
    ? "Nothing waits. Agent documents land here for your approval."
    : "Nothing waits. Agent documents are published at once.";
}

/** What Settings says about documents still waiting; an unread listing never counts as none. */
export function waitingDocumentsText(listing: CorpusInboxListingState["kind"] | "unsent", count: number): string | undefined {
  if (listing === "listed") {
    if (count === 0) return undefined;
    return count === 1 ? "1 document still waits in the inbox" : `${String(count)} documents still wait in the inbox`;
  }
  return listing === "pending" || listing === "idle" ? undefined : "Could not list the inbox";
}
