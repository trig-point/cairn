import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useMemo, useRef } from "react";
import { useUnreachableCorpusHost } from "../../shared/fleet/source.ts";
import { MachineUpdates } from "../../app/components/MachineUpdates.tsx";
import { BackToAgents } from "../../app/layout/agentsView.tsx";

import { AidbView } from "./aidb-view.tsx";
import { useCanonicalInbox } from "./canonical-inbox.ts";
import { claimLoaderAsk } from "./listing-wait.ts";
import { NoCorpusConfigured } from "./no-corpus-configured.tsx";
import { useRememberCorpusSearch, type CorpusRouteSearch } from "./adapters/corpus-session.tsx";
import { useShell } from "./adapters/shell-context.tsx";
import { useStore } from "./adapters/store.ts";
import { TabStrip } from "./adapters/tab-strip.tsx";
import { CorpusDesktop } from "./ui/index.ts";
import {
  useCorpusDocument,
  useCorpusListing,
  useCorpusListingRequested,
  useCorpusTransport,
  type CorpusDocumentState,
  type CorpusListingState,
} from "./state.ts";

function corpusSearchWithHost(
  search: CorpusRouteSearch,
  hostNodeId: string | undefined,
): CorpusRouteSearch {
  if (search.nodeId !== undefined || hostNodeId === undefined) {
    return search;
  }
  return { ...search, nodeId: hostNodeId };
}

function listingOutcomeLabel(listing: CorpusListingState | undefined): string {
  if (listing?.kind === "no-corpus") {
    return "no corpus configured";
  }
  if (listing?.kind === "listing" && listing.refreshFailed !== undefined) {
    return `re-read failed (${listing.refreshFailed}); showing the last confirmed listing`;
  }
  return listing?.kind === "unknown" || listing?.kind === "error"
    ? `unavailable (${listing.message})`
    : listing?.kind === "pending"
      ? "loading"
      : listing?.kind === "listing" && listing.truncated
        ? `incomplete (${listing.note ?? "coverage is incomplete"})`
        : listing?.kind === "listing"
          ? "complete"
          : "not requested";
}

function readTimeLabel(listing: CorpusListingState | undefined): string {
  if (listing?.kind !== "listing" || listing.readAt === null) return "Not read yet";
  const clock = (readAt: string): string =>
    new Date(readAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const first = clock(listing.readAt.first);
  const last = clock(listing.readAt.last);
  return first === last ? `Read ${first}` : `Read ${first} to ${last}`;
}

function documentReadTimeLabel(document: CorpusDocumentState | undefined): string {
  if (document === undefined || document.kind === "pending") return "Reading";
  if (document.kind !== "document") return "Not read";
  const readTime = new Date(document.document.readAt);
  const clock = readTime.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const today = new Date();
  return readTime.toDateString() === today.toDateString()
    ? `Read ${clock}`
    : `Read ${readTime.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" })}, ${clock}`;
}

// A document's read time belongs to its reply, even when the listing was read later.
function CorpusProvenance({ nodeId, relativePath, readerAvailable = true }: CorpusRouteSearch & { readerAvailable?: boolean }): React.JSX.Element {
  const listing = useCorpusListing(nodeId);
  const document = useCorpusDocument(nodeId, relativePath);
  const hasReaderDocument = useStore((state) => state.aidbDocs.some((entry) => entry.path === relativePath));
  const source = document?.kind === "document"
    ? document.document.source
    : listing?.kind === "listing"
      ? "host-folder"
      : undefined;
  const listingOutcome = listingOutcomeLabel(listing);
  const readTime = relativePath === undefined
    ? readTimeLabel(listing)
    : readerAvailable && hasReaderDocument ? documentReadTimeLabel(document) : null;
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-1 pb-2 text-xs text-muted-foreground">
      <BackToAgents walk="corpus-fleet-nav" />
      <Link
        data-walk="corpus-inbox-nav"
        className="text-step--1 text-ink-2 underline decoration-border-strong underline-offset-4 hover:text-accent"
        to="/corpus/inbox"
      >
        inbox
      </Link>
      <Link
        data-walk="corpus-settings-nav"
        className="text-step--1 text-ink-2 underline decoration-border-strong underline-offset-4 hover:text-accent"
        to="/settings"
      >
        settings
      </Link>
      <span data-walk="corpus-machine-badge" className="font-mono">
        machine: {nodeId ?? "unknown"}
      </span>
      {source === "host-folder" ? <span data-walk="corpus-source">Host folder</span> : null}
      {readTime === null ? null : <span data-walk="corpus-verification-state" className="font-mono">{readTime}</span>}
      <span data-walk="corpus-listing-outcome" className="font-mono">
        listing: {listingOutcome}
      </span>
      <span className="font-mono">read-only</span>
    </div>
  );
}

/*
 * The shell owns the open document, the URL owns the deep link, and each has to
 * follow the other without the two effects chasing each other round a loop.
 * previousReaderPath is what breaks the cycle: it records the value the URL was
 * last reconciled with, so a change either side is applied exactly once.
 */
function CorpusBrowser({ nodeId, relativePath }: CorpusRouteSearch): React.JSX.Element {
  const navigate = useNavigate();
  const { openReader, readerDocPath } = useShell();
  const previousReaderPath = useRef<string | null>(null);
  const inbox = useCanonicalInbox();
  useEffect(() => {
    if (relativePath === undefined || relativePath === previousReaderPath.current) {
      return;
    }
    openReader(relativePath);
  }, [openReader, relativePath]);
  useEffect(() => {
    if (readerDocPath === previousReaderPath.current) {
      return;
    }
    previousReaderPath.current = readerDocPath;
    const nextRelativePath = readerDocPath ?? undefined;
    if (nextRelativePath === relativePath) {
      return;
    }
    void navigate({
      to: "/corpus",
      search: { nodeId, relativePath: nextRelativePath },
      replace: true,
    });
  }, [navigate, nodeId, readerDocPath, relativePath]);
  return <AidbView inbox={inbox} />;
}

export function CorpusPage(): React.JSX.Element {
  const navigate = useNavigate();
  const search = useSearch({ from: "/_authenticated/corpus" });
  const transport = useCorpusTransport();
  const rememberSearch = useRememberCorpusSearch();
  const resolvedSearch = useMemo(
    () => corpusSearchWithHost(search, transport.hostNodeId),
    [search, transport.hostNodeId],
  );
  useEffect(() => {
    if (search.nodeId !== undefined || resolvedSearch.nodeId === undefined) {
      return;
    }
    void navigate({ to: "/corpus", search: resolvedSearch, replace: true });
  }, [navigate, resolvedSearch, search.nodeId]);
  // The shell's corpus link reads this back, so leaving and returning lands on
  // the same document instead of the bare route.
  useEffect(() => {
    rememberSearch(resolvedSearch);
  }, [rememberSearch, resolvedSearch]);
  // The corpus store only reads, so without this nothing asks the sidecar and the
  // tree stays empty. Keyed on the node so a host change re-asks exactly once; a listing
  // the store discarded on a reconnect or a new inbox advertiser is asked for again, while
  // its retained rows stay on screen.
  const listing = useCorpusListing(resolvedSearch.nodeId);
  const listingAbsent = !useCorpusListingRequested(resolvedSearch.nodeId);
  const requestedNodeId = useRef<string | undefined>(undefined);
  useEffect(() => {
    const nodeId = resolvedSearch.nodeId;
    if (nodeId === undefined || transport.ready !== true) return;
    if (requestedNodeId.current === nodeId && !listingAbsent) return;
    requestedNodeId.current = nodeId;
    // The route's loader asked on this visit, answered or not; asking again would restart the listing.
    if (claimLoaderAsk(transport.store, nodeId)) return;
    transport.requestStatus(nodeId);
    transport.requestListing?.(nodeId);
  }, [listingAbsent, resolvedSearch.nodeId, transport]);
  const corpusHost = useUnreachableCorpusHost(resolvedSearch.nodeId);
  // Stands above what is shown, never in its place: the host still reads its live folder itself.
  const unreachable = corpusHost === undefined
    ? null
    : <p role="status" className="p-4 text-caution">host-unreachable · {corpusHost}</p>;
  if (listing?.kind === "no-corpus") {
    return (
      <CorpusDesktop className="flex h-screen flex-col">
        <MachineUpdates />
        <CorpusProvenance {...resolvedSearch} readerAvailable={false} />
        {unreachable}
        <NoCorpusConfigured />
      </CorpusDesktop>
    );
  }
  return (
    // The route is the whole page here, giving AidbView's own h-full a height
    // to resolve against; without it, the shell is content-tall.
    <CorpusDesktop className="flex h-screen flex-col">
      <MachineUpdates />
      <CorpusProvenance {...resolvedSearch} />
      {unreachable}
      <TabStrip />
      <div className="min-h-0 flex-1">
        <CorpusBrowser
          nodeId={resolvedSearch.nodeId}
          relativePath={resolvedSearch.relativePath}
        />
      </div>
    </CorpusDesktop>
  );
}
