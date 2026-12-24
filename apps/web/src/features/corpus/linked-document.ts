import { useLayoutEffect, useRef } from "react";

import { mapCorpusListingEntry } from "./adapters/store-mapping.ts";
import type { ParsedDoc } from "./core/index.ts";
import {
  useCorpusInbox,
  useCorpusInboxTransport,
  type CorpusInboxSnapshot,
} from "./inbox-state.ts";
import { useCorpusDocument, useCorpusTransport, type CorpusDocumentState } from "./state.ts";

/** The machine holding the waiting documents; `known` is false until the fleet has said which. */
export type InboxMachine = Readonly<{ nodeId: string | undefined; known: boolean }>;

export type LinkedDocument =
  | Readonly<{ kind: "shown"; doc: ParsedDoc; body: string; waiting: boolean; truncated: boolean }>
  | Readonly<{ kind: "message"; name: string; text: string }>;

function documentName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/iu, "");
}

function parsedDoc(path: string, title: string): ParsedDoc {
  return mapCorpusListingEntry({ relativePath: path, title, kind: "none", modifiedAt: "" });
}

function isNotFound(live: CorpusDocumentState | undefined): boolean {
  return live?.kind === "error" && live.code === "not-found";
}

/** What a link to a document outside the listing shows, from the live read and the waiting listing. */
export function resolveLinkedDocument(
  path: string,
  live: CorpusDocumentState | undefined,
  inbox: CorpusInboxSnapshot,
  machine: InboxMachine,
): LinkedDocument {
  const name = documentName(path);
  const opening = { kind: "message", name, text: `Opening ${name}` } as const;
  const failed = { kind: "message", name, text: `Couldn't open ${name}` } as const;
  if (live === undefined || live.kind === "pending") return opening;
  if (live.kind === "document") {
    return { kind: "shown", doc: parsedDoc(path, ""), body: live.document.content, waiting: false, truncated: false };
  }
  if (!isNotFound(live)) return failed;
  if (inbox.session === "token" || (machine.known && machine.nodeId === undefined)) return failed;
  if (inbox.listing.kind === "refused" || inbox.listing.kind === "unknown") return failed;
  if (inbox.listing.kind !== "listed") return opening;
  const entry = inbox.entries.find((waiting) => waiting.promotesTo === path && waiting.op !== "create-topic");
  if (entry === undefined) return { kind: "message", name, text: `Not found: ${name}` };
  if (entry.stagedBody === null) return failed;
  return {
    kind: "shown",
    doc: parsedDoc(path, entry.title),
    body: entry.stagedBody,
    waiting: true,
    truncated: entry.stagedBodyTruncated,
  };
}

/** Reads the live document for an unlisted link, and asks for the waiting ones only if that has none. */
export function useLinkedDocument(
  path: string | null,
  listingReady: boolean,
  machine: InboxMachine,
): LinkedDocument | null {
  const corpus = useCorpusTransport();
  const inboxTransport = useCorpusInboxTransport();
  const inbox = useCorpusInbox();
  const nodeId = corpus.hostNodeId;
  const live = useCorpusDocument(nodeId, path ?? undefined);
  const readFor = useRef<string | null>(null);
  const askedFor = useRef<string | null>(null);
  const { readDocument, ready } = corpus;
  const { requestInbox, ready: inboxReady } = inboxTransport;
  const wanted = path !== null && listingReady && ready === true && nodeId !== undefined;
  const absent = wanted && isNotFound(live);

  // Layout effects, so an answer kept from an earlier visit is asked again before it is painted.
  useLayoutEffect(() => {
    if (!wanted) {
      readFor.current = null;
      return;
    }
    if (readFor.current === path) return;
    readFor.current = path;
    askedFor.current = null;
    readDocument(nodeId, path);
  }, [wanted, path, nodeId, readDocument]);

  useLayoutEffect(() => {
    if (!absent || !inboxReady || machine.nodeId === undefined) return;
    if (askedFor.current === path || inboxTransport.store.getSnapshot().session === "token") return;
    askedFor.current = path;
    requestInbox(machine.nodeId);
  }, [absent, path, inboxReady, machine.nodeId, requestInbox, inboxTransport.store]);

  if (path === null) return null;
  return resolveLinkedDocument(path, listingReady ? live : undefined, inbox, machine);
}
