import { useNavigate, useParams } from "@tanstack/react-router";
import { useEffect, useMemo, useState, type CSSProperties } from "react";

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
import type { MachineFeed } from "../../shared/fleet/model.js";
import { needsTerminalUpdate, terminalName, useTerminalClient, useTerminalView, type Terminal, type TerminalView } from "../../shared/fleet/terminals.ts";
import { useOptionalAuth } from "../auth.js";
import { Shell } from "../layout/Shell.tsx";
import { agentNavigator, fleetShellChrome } from "./AgentPage.tsx";

const SIGN_IN_AGAIN = "Sign in again";
// A browser zoom leaves less than a pixel between the two heights; a keyboard takes far more.
const KEYBOARD_MIN_COVER_PX = 2;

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

/**
 * The part of the window that an on-screen keyboard leaves, at any width. Safari keeps the window's
 * height and shrinks only the visual viewport; a pinch zoom is not a keyboard.
 */
function useVisibleArea(): CSSProperties | undefined {
  const [area, setArea] = useState<Readonly<{ top: number; height: number }> | undefined>(undefined);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (viewport === null) return undefined;
    const update = (): void => {
      const covered = viewport.scale === 1 && window.innerHeight - viewport.height >= KEYBOARD_MIN_COVER_PX;
      setArea(covered ? { top: viewport.offsetTop, height: viewport.height } : undefined);
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
    };
  }, []);
  return area !== undefined ? { position: "fixed", insetInline: 0, zIndex: 30, ...area } : undefined;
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
    // A terminal has no lease. Unclaimed, the pane sends its size on focus and on change, and never retries.
    leaseState: { kind: "unclaimed", epoch: 1 },
  });
  // A list being read again says nothing about a terminal already on screen.
  const current = started && blocker === "Loading" ? undefined : blocker;
  const line = shownLine({ signedOut, gone, reason: stop?.reason, current, paneError: inputProblem ?? pane.protocolError });
  const paneRetry = pane.notConnected ? pane.retry : undefined;
  const retry = signedOut || gone || current !== undefined ? undefined : stop === undefined ? paneRetry : restart;

  const visibleArea = useVisibleArea();

  const center = (
    <section className="flex h-full min-h-0 flex-col gap-2 bg-bg p-2" style={visibleArea} aria-label="Terminal">
      <div className="flex items-center gap-2">
        <button type="button" className="button-quiet pointer-coarse:min-h-[44px] sm:hidden"
          onClick={() => void navigate({ to: "/" })}>Back</button>
        <h1 className="m-0 min-w-0 flex-1 truncate text-step-0 font-semibold text-ink">{shownName ?? "Terminal"}</h1>
      </div>
      {/* Laid over the terminal: a line that took height would resize the shell. */}
      <div className="relative min-h-0 flex-1">
        {started ? pane.paneContent : null}
        <TerminalNotice line={line ?? pane.scrollbackLabel}
          onRetry={retry} />
      </div>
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
