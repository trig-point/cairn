import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { waitingDocumentsText } from "./approval-texts.ts";
import { useCanonicalInbox } from "./canonical-inbox.ts";
import { useCorpusInbox, useCorpusInboxTransport } from "./inbox-state.ts";

/** Asks for its own listing, so the number is the inbox page's number and no older one. */
export function WaitingDocuments(): React.JSX.Element | null {
  const { nodeId } = useCanonicalInbox();
  const { ready, requestInbox } = useCorpusInboxTransport();
  const { listing, entries } = useCorpusInbox();
  const [sent, setSent] = useState<boolean>();
  useEffect(() => {
    if (nodeId !== undefined && ready) setSent(requestInbox(nodeId) !== null);
  }, [nodeId, ready, requestInbox]);
  let kind: Parameters<typeof waitingDocumentsText>[0] = sent === undefined ? "idle" : listing.kind;
  if (nodeId === undefined || sent === false) kind = "unsent";
  const text = waitingDocumentsText(kind, entries.length);
  if (text === undefined) return null;
  return (
    <p className="m-0 text-step--1 text-ink-2" role="status">
      <Link className="underline underline-offset-4" to="/corpus/inbox">{text}</Link>
    </p>
  );
}
