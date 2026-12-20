import { Link } from "@tanstack/react-router";
import { useEffect, useMemo, useRef } from "react";

import { useFleetSnapshot } from "../fleet/index.ts";
import { InboxView } from "./inbox-view.tsx";
import { useRememberedCorpusSearch } from "./adapters/corpus-session.tsx";
import { NoCorpusConfigured } from "./no-corpus-configured.tsx";
import { useCorpusStatus, useCorpusTransport } from "./state.ts";
import { CorpusDesktop, EmptyState } from "./ui/index.ts";

const INBOX_ACTION_CAPABILITY = "corpus.inbox";
const stripLinkClassName =
  "text-step--1 text-ink-2 underline decoration-border-strong underline-offset-4 hover:text-accent";

type CanonicalInbox = Readonly<{ nodeId: string | undefined; advertisingCount: number }>;

/**
 * The connector offers the inbox actions only on the machine the config names canonical, so a live
 * feed advertising them is where the inbox lives. Two advertising machines is a misconfiguration;
 * the smallest id is used so the choice does not depend on feed order.
 */
function useCanonicalInbox(): CanonicalInbox {
  const snapshot = useFleetSnapshot().data;
  return useMemo(() => {
    const advertising = (snapshot?.feeds ?? [])
      .filter((machineFeed) => machineFeed.feed === "live"
        && machineFeed.actionCapabilities?.includes(INBOX_ACTION_CAPABILITY) === true)
      .map((machineFeed) => machineFeed.machine)
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    return { nodeId: advertising[0], advertisingCount: advertising.length };
  }, [snapshot]);
}

function multipleAdvertisersNotice(canonical: CanonicalInbox): string | null {
  if (canonical.advertisingCount < 2 || canonical.nodeId === undefined) return null;
  const count = canonical.advertisingCount === 2 ? "two" : String(canonical.advertisingCount);
  return `${count} machines advertise the inbox; using ${canonical.nodeId}`;
}

type HostCorpusConfiguration = "no-corpus" | "checking" | "known";

/*
 * No machine advertising the inbox means either no corpus is configured or the canonical machine is
 * down, and only the host's sidecar can tell which. Until it answers, neither is claimed (CAI-2060).
 */
function useHostCorpusConfiguration(canonicalNodeId: string | undefined): HostCorpusConfiguration {
  const transport = useCorpusTransport();
  const { hostNodeId, ready } = transport;
  const status = useCorpusStatus(hostNodeId);
  const statusAbsent = status === undefined;
  const requestedHostNodeId = useRef<string | undefined>(undefined);
  const shouldAsk = canonicalNodeId === undefined && hostNodeId !== undefined && ready === true;
  useEffect(() => {
    if (!shouldAsk || hostNodeId === undefined) return;
    if (requestedHostNodeId.current === hostNodeId && !statusAbsent) return;
    requestedHostNodeId.current = hostNodeId;
    transport.requestStatus(hostNodeId);
  }, [hostNodeId, shouldAsk, statusAbsent, transport]);
  // A live advertiser outranks any answer cached before it appeared.
  if (canonicalNodeId !== undefined) return "known";
  if (status?.kind === "error" && status.code === "no-corpus") return "no-corpus";
  if (shouldAsk && (statusAbsent || status.kind === "pending")) return "checking";
  return "known";
}

function hostlessMachineLabel(hostCorpus: HostCorpusConfiguration): string {
  if (hostCorpus === "no-corpus") return "none, no corpus configured";
  if (hostCorpus === "checking") return "checking";
  return "not connected";
}

export function InboxPage(): React.JSX.Element {
  const canonical = useCanonicalInbox();
  const { nodeId } = canonical;
  const notice = multipleAdvertisersNotice(canonical);
  const rememberedCorpusSearch = useRememberedCorpusSearch();
  const hostCorpus = useHostCorpusConfiguration(nodeId);
  return (
    <CorpusDesktop className="flex h-screen flex-col">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-1 pb-2 text-xs text-muted-foreground">
        <Link data-walk="inbox-fleet-nav" className={stripLinkClassName} to="/">
          fleet
        </Link>
        <Link data-walk="inbox-corpus-nav" className={stripLinkClassName} to="/corpus" search={rememberedCorpusSearch}>
          corpus
        </Link>
        <Link data-walk="inbox-settings-nav" className={stripLinkClassName} to="/settings">
          settings
        </Link>
        <span data-walk="inbox-machine-badge" className="font-mono">
          machine: {nodeId ?? hostlessMachineLabel(hostCorpus)}
        </span>
        {notice === null ? null : (
          <span data-walk="inbox-canonical-notice" role="status">
            {notice}
          </span>
        )}
      </div>
      <main className="min-h-0 flex-1 overflow-hidden p-4">
        {hostCorpus === "known" ? <InboxView nodeId={nodeId} /> : (
          <div className="flex h-full flex-col">
            {hostCorpus === "no-corpus"
              ? <NoCorpusConfigured />
              : <EmptyState variant="panel" className="flex-1" message="Checking whether this deployment has a corpus." />}
          </div>
        )}
      </main>
    </CorpusDesktop>
  );
}
