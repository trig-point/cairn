import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { useMemo, useState } from "react";

import { useOptionalAuth } from "../../app/auth.ts";
import { machineUnavailablePredicate } from "../../shared/chromeFormat.ts";
import type { MachineFeed } from "../../shared/fleet/model.js";
import { needsTerminalUpdate, useTerminalClient, useTerminalView, type Terminal, type TerminalView } from "../../shared/fleet/terminals.ts";
import { useFleetSnapshot } from "../fleet/index.ts";
import { fleetForDisplay } from "../../shared/fleet/derive.ts";
import { PaneRecentProvider } from "../recent-history/index.ts";
import { resolveSidecarWebSocketUrl } from "../transport/index.ts";
import { TerminalFailureNotice, type TerminalConnectionFailure } from "../../shared/ui/terminal-failure-notice.tsx";
import { formatSocketFailure } from "./state-machine.ts";
import { useTerminalPane } from "./TerminalPane.tsx";
import { createTerminalWire, TERMINAL_PANE } from "./wire.ts";

/** What the caller's frame lays out. The row is the listed terminal, absent once it is gone. */
export type TerminalFrameProps = Readonly<{
  row: Terminal | undefined;
  pane: React.ReactNode;
  notice: React.ReactNode;
  keyRow: React.ReactNode;
  /** The stream ended and no attach is running. */
  stopped: boolean;
  /** The list no longer holds the terminal. */
  gone: boolean;
}>;

type TerminalPanelProps = Readonly<{
  id: string | undefined;
  frame: React.ComponentType<TerminalFrameProps>;
  waiting: React.ReactNode;
}>;

export function TerminalPanel({ id, frame, waiting }: TerminalPanelProps): React.ReactNode {
  const client = useTerminalClient();
  return client === undefined || id === undefined
    ? waiting
    : (
      <PaneRecentProvider key={id} value={client.recent}>
        <AttachedTerminal id={id} frame={frame} />
      </PaneRecentProvider>
    );
}

const SIGN_IN_AGAIN = "Sign in again";
const TERMINAL_GONE = "Terminal is gone";
const RECONNECTING = "Reconnecting to the terminal.";

function machineBlocker(feed: MachineFeed | undefined, machine: string): string | undefined {
  if (feed?.unavailable === "version-mismatch") {
    const sides = feed.versionMismatch;
    if (sides === undefined || sides.connector.protocolVersion === sides.plane.protocolVersion) {
      return `${machine} ${machineUnavailablePredicate(feed, feed.unavailable)}`;
    }
    return `Update ${PRODUCT_NAME} on ${sides.connector.protocolVersion < sides.plane.protocolVersion ? machine : "the host"}`;
  }
  if (feed?.feed !== "live") return `${machine} is offline`;
  return needsTerminalUpdate(feed) ? `Update ${PRODUCT_NAME} on ${machine}` : undefined;
}

/** Why the terminal cannot be attached now, or undefined when it can. */
function attachBlocker(view: TerminalView, row: Terminal | undefined, feed: MachineFeed | undefined): string | undefined {
  if (view === undefined) return "Loading";
  if (view.denied) return SIGN_IN_AGAIN;
  if (row === undefined) return view.problem ?? TERMINAL_GONE;
  const machine = machineBlocker(feed, feed?.machineName ?? row.nodeId);
  if (machine !== undefined) return machine;
  if (row.state === "pending") return "Terminal is still opening";
  // Until the machine lists its actions, it has not said that it takes terminals.
  return feed?.terminals === true ? undefined : "Loading";
}

function TerminalNotice({ line, onRetry }: Readonly<{
  line: TerminalConnectionFailure | string | undefined;
  onRetry: (() => void) | undefined;
}>): React.JSX.Element | null {
  if (line === undefined && onRetry === undefined) return null;
  return (
    <div className="absolute inset-x-0 top-0 z-20 flex items-center gap-2 border-b border-border bg-surface px-2 py-0.5">
      <div className="min-w-0 flex-1 text-step--1 text-caution">
        {typeof line === "object" ? <TerminalFailureNotice failure={line} wrap />
          : <p className="m-0" role={line === "Loading" || line === RECONNECTING ? "status" : "alert"}>{line}</p>}
      </div>
      {onRetry === undefined ? null
        : <button type="button" className="button-quiet pointer-coarse:min-h-[44px]" onClick={onRetry}>Retry</button>}
    </div>
  );
}

/** A stream that stopped with an error: the page holds its socket until the terminal can be attached again. */
function useStreamStop(id: string, view: TerminalView, row: Terminal | undefined, blocker: string | undefined) {
  const [stop, setStop] = useState<Readonly<{ reason: TerminalConnectionFailure | undefined; signedOut: boolean; away: boolean }> | undefined>(undefined);
  const [inputProblem, setInputProblem] = useState<string | undefined>(undefined);
  const wire = useMemo(() => createTerminalWire(id, (code, reason) => {
    const failure = formatSocketFailure({ type: "server-error", code, message: reason });
    setStop({ reason: code === "not-found" ? { ...failure, line: TERMINAL_GONE } : failure, signedOut: code === "unauthorized", away: false });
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
  reason: TerminalConnectionFailure | undefined;
  current: string | undefined;
  paneError: TerminalConnectionFailure | string | null;
}>): TerminalConnectionFailure | string | undefined {
  if (signedOut) return SIGN_IN_AGAIN;
  // A gone terminal keeps the reason of its end; while it is listed, what the machine is doing comes first.
  if (gone) return reason === undefined ? TERMINAL_GONE : { ...reason, line: TERMINAL_GONE };
  return current ?? reason ?? paneError ?? undefined;
}

function AttachedTerminal({ id, frame: Frame }: Readonly<{ id: string; frame: React.ComponentType<TerminalFrameProps> }>): React.JSX.Element {
  const auth = useOptionalAuth();
  const fleet = useFleetSnapshot().data;
  const view = useTerminalView();
  const row = view?.terminals.find((terminal) => terminal.id === id);
  const blocker = fleet === undefined
    ? "Loading"
    : attachBlocker(view, row, fleet.feeds.find((feed) => feed.machine === row?.nodeId));
  // The notice line draws from the held picture; whether the stream stops still reads the live feed above.
  const shownBlocker = fleet === undefined
    ? "Loading"
    : attachBlocker(view, row, fleetForDisplay(fleet).feeds.find((feed) => feed.machine === row?.nodeId));
  const [phase, setPhase] = useState<"waiting" | "started" | "shown">("waiting");
  const started = phase !== "waiting";
  if (blocker === undefined && !started) setPhase("started");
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
  if (pane.frameState === "attached" && phase !== "shown") setPhase("shown");
  const reconnecting = phase === "shown" && pane.frameState !== "attached" ? RECONNECTING : undefined;
  // A list being read again says nothing about a terminal already on screen.
  const current = started && shownBlocker === "Loading" ? undefined : shownBlocker;
  const line = shownLine({ signedOut, gone, reason: stop?.reason, current, paneError: inputProblem ?? pane.protocolError });
  const paneRetry = pane.notConnected ? pane.retry : undefined;
  const retry = signedOut || gone || current !== undefined ? undefined : stop === undefined ? paneRetry : restart;

  return (
    <Frame
      row={row}
      pane={started ? pane.paneContent : null}
      notice={<TerminalNotice line={line ?? reconnecting ?? pane.scrollbackLabel} onRetry={retry} />}
      keyRow={pane.keyRow}
      stopped={stop !== undefined}
      gone={gone}
    />
  );
}
