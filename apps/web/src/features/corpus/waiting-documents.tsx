import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { waitingDocumentsText, waitingListing } from "./approval-texts.ts";
import { useCanonicalInbox } from "./canonical-inbox.ts";
import { useCorpusInbox, useCorpusInboxTransport } from "./inbox-state.ts";

/** Asks for its own listing, so the number is the inbox page's number and no older one. */
export function WaitingDocuments(): React.JSX.Element | null {
  const { nodeId, known } = useCanonicalInbox();
  const { ready, requestInbox } = useCorpusInboxTransport();
  const { listing, entries } = useCorpusInbox();
  const [asked, setAsked] = useState<{ nodeId: string; sent: boolean }>();
  useEffect(() => {
    if (nodeId !== undefined && ready) setAsked({ nodeId, sent: requestInbox(nodeId) !== null });
  }, [nodeId, ready, requestInbox]);
  const text = waitingDocumentsText(waitingListing(known, nodeId, asked, listing.kind), entries.length);
  return text === undefined ? null : <WaitingDocumentsNotice text={text} />;
}

export function WaitingDocumentsNotice({ text }: { text: string }): React.JSX.Element {
  return (
    <p className="m-0 text-step--1 text-ink-2" role="status">
      <Link className="underline underline-offset-4 pointer-coarse:inline-flex pointer-coarse:min-h-[44px] pointer-coarse:items-center" to="/corpus/inbox">{text}</Link>
    </p>
  );
}
