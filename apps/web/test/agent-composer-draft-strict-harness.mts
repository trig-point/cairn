import { createElement, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

import { ComposerDraftsFixture } from "../src/features/agent/components/composerDraftsFixture.tsx";
import { AgentSurface } from "../src/features/agent/components/AgentSurface.tsx";
import { ComposerDraftReleaser } from "../src/features/agent/composerDrafts.ts";
import { Toaster } from "../src/shared/ui/index.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import type { FleetSnapshot } from "../src/shared/fleet/model.ts";
import { FleetSourceProvider } from "../src/shared/fleet/source.ts";

/** Mounts the drafts fixture on the dev server, whose development React replays mount effects. */
export function mountComposerDraftsFixture(container: HTMLElement): void {
  createRoot(container).render(createElement(ComposerDraftsFixture));
}

type Listed = "A" | "B";

/** Both agents run in one pane, each on its own terminal. */
function agentState(agent: Listed): Extract<Parameters<LiveFleetSource["receive"]>[0], { type: "agent.state" }> {
  return { type: "agent.state", nodeId: "orbit", agentId: `terminal-${agent}`, name: agent, sessionId: `session-${agent}`, paneId: "pane-1",
    parentAgentId: null, questionId: null, occurrenceId: `launch-${agent}`, state: "waiting", agentKind: "claude" };
}

function status(rosterComplete: boolean): Parameters<LiveFleetSource["receive"]>[0] {
  return { type: "agent.feed.status", nodeId: "orbit", status: "feed-available", rosterComplete, promptAttachments: true };
}

function LiveComposer({ source, listen }: { source: LiveFleetSource; listen: (open: (agent: Listed) => void) => void }): React.JSX.Element {
  const [snapshot, setSnapshot] = useState(() => source.snapshot());
  const [open, setOpen] = useState<Listed>();
  const shown = useRef<FleetSnapshot["agents"][number]>(undefined);
  useEffect(() => source.subscribe(setSnapshot), [source]);
  useEffect(() => listen(setOpen), [listen]);
  const listed = snapshot.agents.find((agent) => agent.name === open);
  const live = snapshot.transport.state === "live";
  // The page keeps the last row of the open agent on screen while the connection is away.
  if (listed !== undefined) shown.current = listed;
  else if (live || shown.current?.name !== open) shown.current = undefined;
  const agent = shown.current;
  const feed = snapshot.feeds.find((candidate) => candidate.machine === "orbit");
  const surface = agent === undefined || feed === undefined ? null : createElement(AgentSurface, {
      key: agent.id, agent, machineFeed: feed, attachmentsAvailable: live && feed.promptAttachments === true,
      currentUser: "operator", leaseOwner: "operator",
      leaseState: { kind: live ? "yours" : "lease-unknown", ownerId: "operator", epoch: 4, expiresAt: null, reason: null, requestId: null, asOf: null },
      terminal: { frameState: "attached", droppedOutput: false, paneContent: null, protocolError: null },
      onSendPrompt: () => false,
    });
  return createElement(FleetSourceProvider, { source, children: [
    createElement(ComposerDraftReleaser, { key: "releaser" }), createElement(Toaster, { key: "toasts" }), surface,
  ] });
}

/** The composer over the real live source and draft releaser, fed with the machine's messages. */
export function mountLiveComposer(container: HTMLElement) {
  const source = new LiveFleetSource({ onProtocolError: (error) => { throw error; } });
  source.setTransportState("live");
  let open: (agent: Listed) => void = () => undefined;
  let mounted: () => void;
  const ready = new Promise<void>((resolve) => { mounted = resolve; });
  const listen = (next: (agent: Listed) => void): void => { open = next; mounted(); };
  createRoot(container).render(createElement(LiveComposer, { source, listen }));
  const list = (agents: readonly Listed[], rosterComplete = true): void => {
    for (const agent of agents) source.receive(agentState(agent));
    source.receive(status(rosterComplete));
  };
  return {
    ready,
    list,
    open: (agent: Listed): void => open(agent),
    /** /clear in A: the old launch leaves before its successor's row arrives, if one does, in the named pane. */
    clearA: (successorPane: string | null = "pane-1"): void => {
      source.receive({ type: "agent.gone", nodeId: "orbit", agentId: "terminal-A", sessionId: "session-A", paneId: "pane-1",
        occurrenceId: "launch-A", reason: "snapshot-absent", replacedBy: { occurrenceId: "launch-A-cleared" } });
      if (successorPane !== null) source.receive({ ...agentState("A"), paneId: successorPane, occurrenceId: "launch-A-cleared" });
    },
    cut: (): void => source.setTransportState("down", "socket closed"),
    reconnect: (agents: readonly Listed[], rosterComplete = true): void => {
      source.beginTransportRecovery();
      source.setTransportState("live");
      list(agents, rosterComplete);
    },
  };
}
