import { useNavigate, useParams } from "@tanstack/react-router";
import { useMemo, useState } from "react";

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
import type { MachineFeed } from "../../shared/fleet/model.js";
import { useTerminalClient, useTerminalView, type Terminal, type TerminalView } from "../../shared/fleet/terminals.ts";
import { useOptionalAuth } from "../auth.js";
import { Shell } from "../layout/Shell.tsx";
import { agentNavigator, fleetShellChrome } from "./AgentPage.tsx";

const SIGN_IN_AGAIN = "Sign in again";

/** Why the terminal cannot be attached now, or undefined when it can. */
function attachBlocker(view: TerminalView, row: Terminal | undefined, feed: MachineFeed | undefined): string | undefined {
  if (view === undefined) return "Loading";
  if (view.denied) return SIGN_IN_AGAIN;
  if (row === undefined) return view.problem ?? "Terminal is gone";
  const machine = feed?.machineName ?? row.nodeId;
  if (feed?.feed !== "live") return `${machine} is offline`;
  if (row.state === "pending") return "Terminal is still opening";
  if (feed.terminals === true) return undefined;
  // A machine that has listed no action yet has not said whether it takes terminals.
  return (feed.actionCapabilities?.length ?? 0) > 0 ? `Update Cairn on ${machine}` : "Loading";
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
  const shownName = row === undefined ? name : row.label === "" ? row.folder : row.label;
  if (shownName !== name) setName(shownName);
  const blocker = fleet === undefined
    ? "Loading"
    : attachBlocker(view, row, fleet.feeds.find((feed) => feed.machine === row?.nodeId));
  const [started, setStarted] = useState(false);
  if (blocker === undefined && !started) setStarted(true);
  const [ended, setEnded] = useState<string | undefined>(undefined);
  const wire = useMemo(() => createTerminalWire(id, (code, message) => {
    setEnded(code === "unauthorized" ? SIGN_IN_AGAIN : message);
  }), [id]);
  const pane = useTerminalPane({
    ...TERMINAL_PANE,
    paneId: id,
    url: resolveSidecarWebSocketUrl(),
    ...(auth?.token === undefined ? {} : { token: auth.token }),
    ...(auth?.accessSession === true ? { credentialless: true } : {}),
    enabled: started && ended === undefined && view?.denied !== true,
    wire,
    // Anything the pane would say inside its own box would take rows from the shell.
    noticesApart: true,
    // A terminal has no lease. The page counts as its holder, so the pane sends its size.
    leaseState: { kind: "yours", epoch: 1 },
  });
  // A list being read again says nothing about a terminal already on screen.
  const notice = ended ?? (started && blocker === "Loading" ? undefined : blocker) ?? pane.protocolError;

  const center = (
    <section className="flex h-full min-h-0 flex-col gap-2 p-2" aria-label="Terminal">
      <div className="flex items-center gap-2">
        <button type="button" className="button-quiet pointer-coarse:min-h-[44px] sm:hidden"
          onClick={() => void navigate({ to: "/" })}>Back</button>
        <h1 className="m-0 min-w-0 flex-1 truncate text-step-0 font-semibold text-ink">{shownName ?? "Terminal"}</h1>
      </div>
      {/* Laid over the terminal: a line that took height would resize the shell. */}
      <div className="relative min-h-0 flex-1">
        {started ? pane.paneContent : null}
        <TerminalNotice line={notice ?? pane.scrollbackLabel}
          onRetry={pane.notConnected && ended === undefined ? pane.retry : undefined} />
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
