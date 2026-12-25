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
  | Readonly<{ kind: "message"; name: string; text: string; answers: boolean }>;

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
  // `answers`: the line is an answer about this document, not a report that it could not be asked.
  const message = (text: string, answers: boolean) => ({ kind: "message", name, text, answers }) as const;
  const opening = message(`Opening ${name}`, false);
  const failed = message(`Couldn't open ${name}`, false);
  const forbidden = message(failed.text, true);
  if (live === undefined || live.kind === "pending") return opening;
  if (live.kind === "document") {
    return { kind: "shown", doc: parsedDoc(path, ""), body: live.document.content, waiting: false, truncated: false };
  }
  if (!isNotFound(live)) return live.kind === "error" && live.code === "operator-session-required" ? forbidden : failed;
  if (inbox.session === "token") return forbidden;
  if (machine.known && machine.nodeId === undefined) return failed;
  if (inbox.listing.kind === "refused" || inbox.listing.kind === "unknown") return failed;
  if (inbox.listing.kind !== "listed") return opening;
  const entry = inbox.entries.find((waiting) => waiting.promotesTo === path);
  if (entry === undefined) return message(`Not found: ${name}`, true);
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
  const kept = useRef<Readonly<{ key: string; view: LinkedDocument }> | null>(null);
  const { readDocument, ready } = corpus;
  const { requestInbox, ready: inboxReady } = inboxTransport;
  const wanted = path !== null && listingReady && ready === true && nodeId !== undefined;
  const absent = wanted && isNotFound(live);

  const unasked = live === undefined;

  // Layout effects, so an answer kept from an earlier visit is asked again before it is painted.
  // A dropped answer (`unasked`) is read again, with the waiting documents after it.
  useLayoutEffect(() => {
    if (!wanted) {
      readFor.current = null;
      return;
    }
    const read = `${nodeId}\u0000${path}`;
    // A machine that left is owed a fresh live read on its return, before its list is asked.
    const left = `${read}\u0000left`;
    const away = machine.known && machine.nodeId === undefined;
    const asked = readFor.current === read || (away && readFor.current === left);
    readFor.current = away ? left : read;
    if (asked && !unasked) return;
    askedFor.current = null;
    readDocument(nodeId, path);
  }, [wanted, unasked, path, nodeId, readDocument, machine.known, machine.nodeId]);

  useLayoutEffect(() => {
    if (!absent || !inboxReady || machine.nodeId === undefined) return;
    // The render's answer may be the earlier visit's, which the effect above has just asked again.
    if (!isNotFound(corpus.store.getDocument(nodeId, path))) return;
    const asked = `${machine.nodeId}\u0000${path}`;
    if (askedFor.current === asked || inboxTransport.store.getSnapshot().session === "token") return;
    askedFor.current = asked;
    requestInbox(machine.nodeId);
  }, [absent, path, nodeId, corpus.store, inboxReady, machine.nodeId, requestInbox, inboxTransport.store]);

  if (path === null) return null;
  const view = resolveLinkedDocument(path, listingReady ? live : undefined, inbox, machine);
  // Text on screen is replaced only by an answer about this document: new text, or a message that
  // `answers`. A clear drops it.
  const key = `${path}\u0000${corpus.store.clears}`;
  if (view.kind === "shown") kept.current = { key, view };
  else if (view.answers) kept.current = null;
  else if (kept.current?.key === key) return kept.current.view;
  return view;
}
