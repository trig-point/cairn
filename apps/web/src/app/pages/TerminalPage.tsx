import { useNavigate, useParams } from "@tanstack/react-router";
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";

import {
  applyFeeds,
  dropUnreachable,
  needsYouItems,
  preSessionNavigator,
  useFleetSnapshot,
  useFleetUiStore,
  useNewGroupClosesWithPage,
  useRailGroups,
  useRailWidthControls,
} from "../../features/fleet/index.ts";
import { PaneRecentProvider } from "../../features/recent-history/index.ts";
import { createTerminalWire, TERMINAL_PANE, useTerminalPane } from "../../features/terminal/index.ts";
import { resolveSidecarWebSocketUrl } from "../../features/transport/index.ts";
import { machineUnavailablePredicate } from "../../shared/chromeFormat.ts";
import { usePaneHeightHold } from "../../shared/usePaneHeightHold.ts";
import type { MachineFeed } from "../../shared/fleet/model.js";
import { needsTerminalUpdate, terminalName, useTerminalClient, useTerminalView, type Terminal, type TerminalView } from "../../shared/fleet/terminals.ts";
import { useOptionalAuth } from "../auth.js";
import { Shell } from "../layout/Shell.tsx";
import { agentNavigator, fleetShellChrome } from "./AgentPage.tsx";

const SIGN_IN_AGAIN = "Sign in again";

function machineBlocker(feed: MachineFeed | undefined, machine: string): string | undefined {
  if (feed?.unavailable === "version-mismatch") {
    const sides = feed.versionMismatch;
    if (sides === undefined || sides.connector.protocolVersion === sides.plane.protocolVersion) {
      return `${machine} ${machineUnavailablePredicate(feed, feed.unavailable)}`;
    }
    return `Update Cairn on ${sides.connector.protocolVersion < sides.plane.protocolVersion ? machine : "the host"}`;
  }
  if (feed?.feed !== "live") return `${machine} is offline`;
  return needsTerminalUpdate(feed) ? `Update Cairn on ${machine}` : undefined;
}

/** Why the terminal cannot be attached now, or undefined when it can. */
function attachBlocker(view: TerminalView, row: Terminal | undefined, feed: MachineFeed | undefined): string | undefined {
  if (view === undefined) return "Loading";
  if (view.denied) return SIGN_IN_AGAIN;
  if (row === undefined) return view.problem ?? "Terminal is gone";
  const machine = machineBlocker(feed, feed?.machineName ?? row.nodeId);
  if (machine !== undefined) return machine;
  if (row.state === "pending") return "Terminal is still opening";
  // Until the machine lists its actions, it has not said that it takes terminals.
  return feed?.terminals === true ? undefined : "Loading";
}

function TerminalNotice({ line, onRetry }: Readonly<{
  line: string | undefined;
  onRetry: (() => void) | undefined;
}>): React.JSX.Element | null {
  if (line === undefined && onRetry === undefined) return null;
  return (
    <div className="absolute inset-x-0 top-0 z-20 flex items-center gap-2 border-b border-border bg-surface px-2 py-0.5">
      <p className="m-0 min-w-0 flex-1 text-step--1 text-caution" role={line === "Loading" ? "status" : "alert"}>{line}</p>
      {onRetry === undefined ? null
        : <button type="button" className="button-quiet pointer-coarse:min-h-[44px]" onClick={onRetry}>Retry</button>}
    </div>
  );
}

export function TerminalPage(): React.JSX.Element {
  const { terminalId } = useParams({ strict: false });
  const client = useTerminalClient();
  return client === undefined || terminalId === undefined
    ? <Shell center={<p className="p-5 text-ink-2" role="status">Loading</p>} />
    : (
      <PaneRecentProvider key={terminalId} value={client.recent}>
        <TerminalScreen id={terminalId} />
      </PaneRecentProvider>
    );
}

/** A stream that stopped with an error: the page holds its socket until the terminal can be attached again. */
function useStreamStop(id: string, view: TerminalView, row: Terminal | undefined, blocker: string | undefined) {
  const [stop, setStop] = useState<Readonly<{ reason: string | undefined; signedOut: boolean; away: boolean }> | undefined>(undefined);
  const [inputProblem, setInputProblem] = useState<string | undefined>(undefined);
  const wire = useMemo(() => createTerminalWire(id, (code, reason) => {
    setStop({ reason, signedOut: code === "unauthorized", away: false });
  }, setInputProblem), [id]);
  // Only the list says that a terminal is gone, and it stays gone while the list is read again.
  const missing = view !== undefined && view.denied !== true && view.problem === undefined && row === undefined;
  const [gone, setGone] = useState(false);
  if (missing && !gone) setGone(true);
  const signedOut = view?.denied === true || stop?.signedOut === true;
  // A stopped stream attaches again by itself once a machine that went away is back.
  if (stop !== undefined && !stop.signedOut && !gone && !missing) {
    // A fault from before the machine went away says nothing about how the terminal ended.
    if (blocker !== undefined && blocker !== "Loading" && !stop.away) setStop({ ...stop, reason: undefined, away: true });
    if (blocker === undefined && stop.away) setStop(undefined);
  }
  return { wire, inputProblem, stop, gone, signedOut, restart: () => setStop(undefined) };
}

function shownLine({ signedOut, gone, reason, current, paneError }: Readonly<{
  signedOut: boolean;
  gone: boolean;
  reason: string | undefined;
  current: string | undefined;
  paneError: string | null;
}>): string | undefined {
  if (signedOut) return SIGN_IN_AGAIN;
  // A gone terminal keeps the reason of its end; while it is listed, what the machine is doing comes first.
  if (gone) return reason ?? "Terminal is gone";
  return current ?? reason ?? paneError ?? undefined;
}

function TerminalBody({ pane, notice, pageRef, onArea }: Readonly<{
  pageRef: React.RefObject<HTMLElement | null>;
  pane: React.ReactNode;
  notice: React.ReactNode;
  onArea: (area: CSSProperties | undefined) => void;
}>): React.JSX.Element {
  const regionRef = useRef<HTMLDivElement>(null);
  const paneBoxRef = useRef<HTMLDivElement>(null);
  const area = usePaneHeightHold(regionRef, paneBoxRef, false, pageRef);
  useLayoutEffect(() => onArea(area), [area?.height, onArea]);
  return (
    // Laid over the terminal: a line that took height would resize the shell.
    <div className="relative min-h-0 flex-1" ref={regionRef}>
      <div className="absolute inset-0 overflow-y-auto overscroll-contain">
        <div className="h-full" ref={paneBoxRef}>{pane}</div>
      </div>
      {notice}
    </div>
  );
}

function TerminalScreen({ id }: Readonly<{ id: string }>): React.JSX.Element {
  const navigate = useNavigate();
  const auth = useOptionalAuth();
  const fleet = useFleetSnapshot().data;
  const view = useTerminalView();
  const railGroups = useRailGroups();
  useNewGroupClosesWithPage();
  const railWidthControls = useRailWidthControls();
  const expandedGroupIds = useFleetUiStore((state) => state.expandedGroupIds);
  const toggleGroup = useFleetUiStore((state) => state.toggleGroup);

  const row = view?.terminals.find((terminal) => terminal.id === id);
  const [name, setName] = useState<string | undefined>(undefined);
  const shownName = row === undefined ? name : terminalName(row);
  if (shownName !== name) setName(shownName);
  const blocker = fleet === undefined
    ? "Loading"
    : attachBlocker(view, row, fleet.feeds.find((feed) => feed.machine === row?.nodeId));
  const [started, setStarted] = useState(false);
  if (blocker === undefined && !started) setStarted(true);
  const { wire, inputProblem, stop, gone, signedOut, restart } = useStreamStop(id, view, row, blocker);
  const pane = useTerminalPane({
    ...TERMINAL_PANE,
    paneId: id,
    url: resolveSidecarWebSocketUrl(),
    ...(auth?.token === undefined ? {} : { token: auth.token }),
    ...(auth?.accessSession === true ? { credentialless: true } : {}),
    enabled: started && stop === undefined && !signedOut,
    wire,
    // Anything the pane would say inside its own box would take rows from the shell.
    noticesApart: true,
    // Outside the pane's scroller, so the keys stay at the page's foot.
    keyRowApart: true,
    // A terminal has no lease. Unclaimed, the pane sends its size on focus and on change, and never retries.
    leaseState: { kind: "unclaimed", epoch: 1 },
  });
  // A list being read again says nothing about a terminal already on screen.
  const current = started && blocker === "Loading" ? undefined : blocker;
  const line = shownLine({ signedOut, gone, reason: stop?.reason, current, paneError: inputProblem ?? pane.protocolError });
  const paneRetry = pane.notConnected ? pane.retry : undefined;
  const retry = signedOut || gone || current !== undefined ? undefined : stop === undefined ? paneRetry : restart;

  const pageRef = useRef<HTMLElement>(null);
  const [visibleArea, setVisibleArea] = useState<CSSProperties | undefined>(undefined);

  const center = (
    <section className="flex h-full min-h-0 flex-col gap-2 bg-bg p-2 has-[[data-terminal-key-row]]:pb-0" style={visibleArea} aria-label="Terminal" ref={pageRef}>
      <div className="flex items-center gap-2">
        <button type="button" className="button-quiet pointer-coarse:min-h-[44px] sm:hidden"
          onClick={() => void navigate({ to: "/" })}>Back</button>
        <h1 className="m-0 min-w-0 flex-1 truncate text-step-0 font-semibold text-ink">{shownName ?? "Terminal"}</h1>
      </div>
      <TerminalBody
        pageRef={pageRef}
        pane={started ? pane.paneContent : null}
        notice={<TerminalNotice line={line ?? pane.scrollbackLabel} onRetry={retry} />}
        onArea={setVisibleArea}
      />
      {/* From the first frame: a bar that arrived later would leave the held box its height too tall. */}
      {pane.keyRow}
    </section>
  );

  if (fleet === undefined) return <Shell phoneFullScreen backToAgents center={center} />;
  const snapshot = dropUnreachable(applyFeeds(fleet));
  return (
    <Shell
      {...fleetShellChrome({
        snapshot,
        attentionItems: needsYouItems(fleet),
        selection: null,
        expandedGroupIds,
        railWidthControls,
        onAgentSelect: agentNavigator(navigate),
        onPreSessionSelect: preSessionNavigator((target) => void navigate(target)),
        onGroupToggle: toggleGroup,
        railGroups,
      })}
      phoneFullScreen
      backToAgents
      center={center}
    />
  );
}
