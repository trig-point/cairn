import type { PublishApprovalReading } from "../transport/index.ts";
import type { CorpusInboxListingState } from "./inbox-state.ts";

export function emptyInboxText(reading: PublishApprovalReading): string {
  if (reading.kind !== "ready" && reading.kind !== "saving") return "Nothing waits.";
  return reading.approvalRequired || reading.unproved !== undefined
    ? "Nothing waits. Agent documents land here for your approval."
    : "Nothing waits. Agent documents are published at once.";
}

/** Which listing state Settings speaks for: none until the machines are known, "unsent" where none can be asked. */
export function waitingListing(known: boolean, nodeId: string | undefined, asked: Readonly<{ nodeId: string; sent: boolean }> | undefined,
  listing: CorpusInboxListingState["kind"]): CorpusInboxListingState["kind"] | "unsent" {
  if (!known) return "idle";
  if (nodeId === undefined) return "unsent";
  // Until this machine was asked, the shared listing can still be another one's.
  if (asked?.nodeId !== nodeId) return "idle";
  return asked.sent ? listing : "unsent";
}

/** What Settings says about documents still waiting; an unread listing never counts as none. */
export function waitingDocumentsText(listing: CorpusInboxListingState["kind"] | "unsent", count: number): string | undefined {
  if (listing === "listed") {
    if (count === 0) return undefined;
    return count === 1 ? "1 document still waits in the inbox" : `${String(count)} documents still wait in the inbox`;
  }
  return listing === "pending" || listing === "idle" ? undefined : "Could not list the inbox";
}
