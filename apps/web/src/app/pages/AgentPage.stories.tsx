import type { Meta, StoryObj } from "@storybook/react-vite";
import { useEffect, useMemo } from "react";
import type { AgentKillReportMessage } from "@cairn/contract";

import {
  createPageStory,
  spawnedAgentWithoutSession,
  spawnedAgentWithoutSessionSnapshot,
  readyStartingCodexAgentSnapshot,
  workedStartingCodexAgentSnapshot,
  acceptedKillTransport,
  answeringRecentTransport,
  fakePaneRecentAnswer,
  refusedKillTransport,
  stuckStartingAgentWithoutSessionSnapshot,
  stuckStartingOnForgetMachineSnapshot,
  stuckForgetTarget,
  departedOnForgetMachineSnapshot,
  settledForgetTransport,
  storySendTransport,
} from "./storySupport.tsx";
import {
  LeaseStateStore,
  type LeaseKey,
  type LeaseTransportContextValue,
} from "../../features/lease/index.ts";
import {
  KillStateStore,
  type KillTarget,
  type KillTransportContextValue,
} from "../../features/kill/index.ts";
import { type SendKey, type SendTransportContextValue } from "../../features/send/index.ts";
import {
  createFixtureSnapshot,
  FixtureFleetSource,
} from "../../shared/fleet/fixtureSource.ts";
import type { DepartedAgent, FleetSnapshot } from "../../shared/fleet/model.ts";
import { App } from "../App.tsx";
import { router } from "../router.tsx";

const meta = {
  title: "App/Pages/AgentPage",
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

const nativeRowsSessionId = "session-invoice-retry";
const departedSessionOccurrenceId = "occurrence-departed-invoice-retry";

function killReportTransport(
  target: KillTarget,
  survivors: AgentKillReportMessage["survivors"],
  includeReport = true,
): KillTransportContextValue {
  const store = new KillStateStore();
  const requestId = `story-kill-${target.occurrenceId}`;
  const confirmationId = store.beginConfirm(target);
  if (confirmationId === null
    || !store.confirm(target.occurrenceId, confirmationId)
    || !store.beginKill({ ...target, requestId, confirmationId })) {
    throw new Error("Story kill setup could not start");
  }
  store.receive({
    type: "agent.kill.ack",
    requestId,
    ...target,
    daemonResult: "accepted",
    reportDueMs: 30_000,
  });
  if (includeReport) {
    store.receive({
      type: "agent.gone",
      nodeId: target.nodeId,
      agentId: target.agentId,
      sessionId: target.sessionId,
      paneId: target.paneId,
      occurrenceId: target.occurrenceId,
      reason: "pane-closed",
    });
    store.receive({
      type: "agent.kill.report",
      requestId,
      ...target,
      revision: 1,
      departure: "pane-closed-seen",
      verdict: survivors.length === 0 ? "none-running" : "survivors",
      fullyRemoved: survivors.length === 0,
      agentProcess: survivors.some((process) => process.label === "agent") ? "running" : "gone",
      agentIdentified: true,
      coverage: "complete",
      unobservedCount: 0,
      survivors,
      zombies: [],
      sampledAt: "2026-09-29T12:00:00.000Z",
      rereadAt: "2026-09-29T12:00:02.000Z",
    });
  }
  return { store, sendKill: () => true };
}

function departedSessionSnapshot(): FleetSnapshot {
  const snapshot = createFixtureSnapshot("allLive");
  const agent = snapshot.agents.find((candidate) => candidate.sessionId === nativeRowsSessionId);
  if (agent === undefined) {
    throw new Error(`Story fixture is missing ${nativeRowsSessionId}`);
  }
  const departure: DepartedAgent = {
    machine: agent.machine,
    sessionId: nativeRowsSessionId,
    agentId: agent.id,
    occurrenceId: departedSessionOccurrenceId,
    name: agent.name,
    reason: "pane-closed",
  };
  return {
    ...snapshot,
    agents: snapshot.agents.filter((candidate) => candidate.sessionId !== nativeRowsSessionId),
    departures: [...snapshot.departures, departure],
  };
}

const departedSessionKillTarget: KillTarget = {
  nodeId: "orbit",
  sessionId: nativeRowsSessionId,
  agentId: "invoice-retry",
  occurrenceId: departedSessionOccurrenceId,
  paneId: "pane-invoice-retry",
};

const departedOccurrenceKillTarget: KillTarget = {
  nodeId: spawnedAgentWithoutSession.nodeId,
  sessionId: `occurrence:${spawnedAgentWithoutSession.occurrenceId}`,
  agentId: spawnedAgentWithoutSession.agentId,
  occurrenceId: spawnedAgentWithoutSession.occurrenceId,
  paneId: spawnedAgentWithoutSession.paneId,
};

// A claim is granted immediately, so the page sends pane.resize as the holder.
function grantingLeaseTransport(): LeaseTransportContextValue {
  const store = new LeaseStateStore();
  store.setConnectionIdentity("story-owner");
  const claimLease = (key: LeaseKey): boolean => {
    // A take over is a new hold and carries the next epoch; the keepalive's renewal keeps its own.
    const current = store.get(key);
    const epoch = current.kind === "yours" ? current.epoch : current.epoch + 1;
    if (!store.beginClaim(key, "story-claim")) {
      return false;
    }
    return store.receive({
      type: "lease.granted",
      nodeId: key.nodeId,
      requestId: "story-claim",
      sessionId: key.sessionId,
      ownerId: "story-owner",
      epoch,
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
  };
  // Released immediately too, so a story can hand the pane back and watch it again.
  const releaseLease = (key: LeaseKey, epoch: number): boolean => {
    if (!store.beginRelease(key, "story-release", epoch)) {
      return false;
    }
    return store.receive({
      type: "lease.released",
      nodeId: key.nodeId,
      requestId: "story-release",
      sessionId: key.sessionId,
      epoch,
      reason: "released",
    });
  };
  return { store, claimLease, releaseLease };
}

// The sidecar's part: the operator's input takes the pane at the next epoch, then lands.
function takeoverSendTransport(store: LeaseStateStore): SendTransportContextValue {
  const takeOver = (key: SendKey): boolean => {
    const current = store.get(key);
    if (current.kind !== "yours") {
      store.receive({
        type: "lease.granted",
        nodeId: key.nodeId,
        requestId: "story-input",
        sessionId: key.sessionId,
        ownerId: "story-owner",
        epoch: current.epoch + 1,
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    }
    return true;
  };
  return {
    ...storySendTransport(),
    sendInput: takeOver,
    sendKeys: takeOver,
    sendPrompt: takeOver,
    sendTerminalReply: () => true,
  };
}

/**
 * With no holder, a page that views a pane sizes it to its own fit (decision 24). `heldElsewhere`
 * starts the pane held by another page, so this page watches it at the pane's own rows until it
 * takes over.
 */
function NativeRowsAgentPage({ heldElsewhere = false, harness }: { readonly heldElsewhere?: boolean; readonly harness?: string }): React.JSX.Element {
  const source = useMemo(() => {
    const snapshot = createFixtureSnapshot("allLive");
    const agents = snapshot.agents.map((agent) => (
      agent.sessionId === nativeRowsSessionId
        ? { ...agent, nativeRows: 61, ...(harness === undefined ? {} : { harness }) }
        : agent
    ));
    return new FixtureFleetSource("allLive", { ...snapshot, agents });
  }, [harness]);
  const leaseTransport = useMemo(() => {
    const transport = grantingLeaseTransport();
    const nativeRowsAgent = source.snapshot().agents.find((agent) => agent.sessionId === nativeRowsSessionId);
    if (heldElsewhere && nativeRowsAgent !== undefined) {
      transport.store.receive({
        type: "lease.granted",
        nodeId: nativeRowsAgent.machine,
        requestId: "story-other-page",
        sessionId: nativeRowsSessionId,
        ownerId: "story-other-page",
        epoch: 1,
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    }
    return transport;
  }, [heldElsewhere, source]);

  useEffect(() => {
    const handleNativeRows = (event: Event): void => {
      const nativeRowsEvent = event as CustomEvent<{ readonly height?: unknown; readonly width?: unknown }>;
      const height = nativeRowsEvent.detail?.height;
      const width = nativeRowsEvent.detail?.width;
      if (typeof height !== "number") {
        return;
      }
      const snapshot = source.snapshot();
      // A width rides along only when the connector vouches for one; a null width withdraws it.
      source.push({
        ...snapshot,
        agents: snapshot.agents.map((agent) => {
          if (agent.sessionId !== nativeRowsSessionId) {
            return agent;
          }
          if (width === null) {
            const withoutColumns = { ...agent, nativeRows: height };
            delete withoutColumns.nativeColumns;
            return withoutColumns;
          }
          return typeof width === "number"
            ? { ...agent, nativeRows: height, nativeColumns: width }
            : { ...agent, nativeRows: height };
        }),
      });
    };
    window.addEventListener("cairn-native-rows", handleNativeRows);
    return () => window.removeEventListener("cairn-native-rows", handleNativeRows);
  }, [source]);

  useEffect(() => {
    const releaseInput = (event: Event): void => {
      const detail = (event as CustomEvent<{ released: boolean; state: string }>).detail;
      const agent = source.snapshot().agents.find((candidate) => candidate.sessionId === nativeRowsSessionId);
      if (agent === undefined) {
        throw new Error("Story agent is missing");
      }
      const key = { nodeId: agent.machine, sessionId: nativeRowsSessionId };
      detail.released = leaseTransport.releaseLease(key, leaseTransport.store.get(key).epoch);
      detail.state = leaseTransport.store.get(key).kind;
    };
    window.addEventListener("cairn-release-input", releaseInput);
    return () => window.removeEventListener("cairn-release-input", releaseInput);
  }, [leaseTransport, source]);

  const sendTransport = useMemo(() => takeoverSendTransport(leaseTransport.store), [leaseTransport]);

  return createPageStory(
    "/agents/session-invoice-retry",
    "allLive",
    { fleetSource: source, leaseTransport, sendTransport },
  );
}

export const OrchestratorOpen: Story = {
  render: () => createPageStory("/agents/session-atlas-orch", "orchestratorWithQuestion"),
};

/** The orchestrator's terminal in the whole app, on the browser's own address, so a test can read the URL. */
export const OrchestratorTerminalInApp: Story = {
  render: () => {
    router.history.replace("/agents/session-atlas-orch");
    return <App auth={{ token: "storybook-token" }} fleetSource={new FixtureFleetSource("orchestratorWithQuestion")} />;
  },
};

/** The old per-orchestrator overview address, which now lands on the orchestrator's card on the home page. */
export const OrchestratorOverviewRedirect: Story = {
  render: () => {
    router.history.replace("/agents/session-atlas-orch?view=overview");
    return <App auth={{ token: "storybook-token" }} fleetSource={new FixtureFleetSource("orchestratorWithQuestion")} />;
  },
};

export const AgentOpenWithQuestionPending: Story = {
  render: () => createPageStory("/agents/session-invoice-retry", "orchestratorWithQuestion"),
};

export const AgentOpenOnDroppedFeed: Story = {
  render: () => createPageStory("/agents/session-invoice-retry", "oneFeedDropped"),
};

export const AgentOpenOnResolvedDroppedFeed: Story = {
  render: () => createPageStory("/agents/session-invoice-retry", "agentFeedDroppedOnLiveMachine"),
};

export const AgentOpenOnUnattachedPane: Story = {
  render: () => createPageStory("/agents/session-invoice-retry", "allLive"),
};

// Rows 3,055 to 4,053 and the prompt: the 1,000 rows a pane that printed 1 to 4,053 returns.
const limitReachedRecentText = [
  ...[...Array(999).keys()].map((rowIndex) => `\u001b[32m${String(3_055 + rowIndex)}\u001b[0m`),
  "$ ",
].join("\r\n");

const screenOnlyRecentText = [
  "\u001b[1m> run the connector tests\u001b[0m",
  ...[...Array(30).keys()].map((rowIndex) => `  ok ${String(rowIndex + 1)} - connector reads pane ${String(rowIndex + 1)}`),
].join("\r\n");

export const AgentOpenWithScrollback: Story = {
  render: () => createPageStory("/agents/session-invoice-retry", "allLive", {
    paneRecentTransport: answeringRecentTransport(() => fakePaneRecentAnswer() ?? {
      kind: "rows",
      text: limitReachedRecentText,
      truncated: true,
      coverage: "limit-reached",
    }),
  }),
};

export const AgentOpenWithScreenOnlyScrollback: Story = {
  render: () => createPageStory("/agents/session-invoice-retry", "allLive", {
    paneRecentTransport: answeringRecentTransport({
      kind: "rows",
      text: screenOnlyRecentText,
      truncated: false,
      coverage: "screen-only",
    }),
  }),
};

export const AgentOpenWithScrollbackRefused: Story = {
  render: () => createPageStory("/agents/session-invoice-retry", "allLive", {
    paneRecentTransport: answeringRecentTransport({
      kind: "refused",
      code: "not-implemented",
      message: "Recent rows of pane w1:p2 on node orbit cannot be read: the machine does not support pane.read",
    }),
  }),
};

export const AgentOpenWithNativeRows: Story = {
  render: () => <NativeRowsAgentPage />,
};

/** A Claude agent, whose touch key row adds Shift+Tab, Ctrl-X and Ctrl-S. */
export const AgentOpenWithNativeRowsClaude: Story = {
  render: () => <NativeRowsAgentPage harness="claude" />,
};

export const AgentOpenWithNativeRowsHeldElsewhere: Story = {
  render: () => <NativeRowsAgentPage heldElsewhere />,
};

export const UnknownSessionId: Story = {
  render: () => createPageStory("/agents/unknown-session", "allLive"),
};

export const NoSession: Story = {
  render: () => createPageStory(
    spawnedAgentWithoutSession.routePath,
    "orchestratorWithQuestion",
    { snapshot: spawnedAgentWithoutSessionSnapshot() },
  ),
};

export const ReadyStartingPastTwoMinutes: Story = {
  render: () => createPageStory(
    spawnedAgentWithoutSession.routePath,
    "orchestratorWithQuestion",
    { snapshot: readyStartingCodexAgentSnapshot() },
  ),
};

export const WorkedStartingNoSession: Story = {
  render: () => createPageStory(
    spawnedAgentWithoutSession.routePath,
    "orchestratorWithQuestion",
    { snapshot: workedStartingCodexAgentSnapshot() },
  ),
};

export const StuckStarting: Story = {
  render: () => createPageStory(
    spawnedAgentWithoutSession.routePath,
    "orchestratorWithQuestion",
    { snapshot: stuckStartingAgentWithoutSessionSnapshot() },
  ),
};

export const StuckStartingKillRefused: Story = {
  render: () => createPageStory(
    spawnedAgentWithoutSession.routePath,
    "orchestratorWithQuestion",
    {
      snapshot: stuckStartingAgentWithoutSessionSnapshot(),
      killTransport: refusedKillTransport(spawnedAgentWithoutSession.occurrenceId),
    },
  ),
};

export const StuckStartingKillAccepted: Story = {
  render: () => createPageStory(
    spawnedAgentWithoutSession.routePath,
    "orchestratorWithQuestion",
    {
      snapshot: stuckStartingAgentWithoutSessionSnapshot(),
      killTransport: acceptedKillTransport(spawnedAgentWithoutSession.occurrenceId),
    },
  ),
};

export const StuckStartingWithPendingKillReport: Story = {
  render: () => createPageStory(
    spawnedAgentWithoutSession.routePath,
    "orchestratorWithQuestion",
    {
      snapshot: stuckStartingAgentWithoutSessionSnapshot(),
      killTransport: killReportTransport(departedOccurrenceKillTarget, [], false),
    },
  ),
};

export const DepartedSessionFullyRemoved: Story = {
  render: () => createPageStory("/agents/session-invoice-retry", "allLive", {
    snapshot: departedSessionSnapshot(),
    killTransport: killReportTransport(departedSessionKillTarget, []),
  }),
};

export const DepartedOccurrenceWithRunningProcesses: Story = {
  render: () => createPageStory(
    spawnedAgentWithoutSession.routePath,
    "orchestratorWithQuestion",
    {
      snapshot: departedOnForgetMachineSnapshot(),
      killTransport: killReportTransport(departedOccurrenceKillTarget, [
        { pid: 26108, basename: "node.exe", label: "agent" },
        { pid: 26112, basename: "git.exe", label: "started-by-agent" },
      ]),
    },
  ),
};

export const StuckStartingForgetOffered: Story = {
  render: () => createPageStory(
    spawnedAgentWithoutSession.routePath,
    "orchestratorWithQuestion",
    { snapshot: stuckStartingOnForgetMachineSnapshot() },
  ),
};

export const StuckStartingForgetPaneClosed: Story = {
  render: () => createPageStory(
    spawnedAgentWithoutSession.routePath,
    "orchestratorWithQuestion",
    {
      snapshot: stuckStartingOnForgetMachineSnapshot(),
      forgetTransport: settledForgetTransport(stuckForgetTarget, "pane_closed"),
    },
  ),
};

export const StuckStartingForgetLiveAgent: Story = {
  render: () => createPageStory(
    spawnedAgentWithoutSession.routePath,
    "orchestratorWithQuestion",
    {
      snapshot: stuckStartingOnForgetMachineSnapshot(),
      forgetTransport: settledForgetTransport(stuckForgetTarget, "live_agent"),
    },
  ),
};

export const StuckStartingForgetNotConnected: Story = {
  render: () => createPageStory(
    spawnedAgentWithoutSession.routePath,
    "orchestratorWithQuestion",
    {
      snapshot: stuckStartingOnForgetMachineSnapshot(),
      forgetTransport: settledForgetTransport(stuckForgetTarget, "no_leg"),
    },
  ),
};

export const StuckStartingForgetEarlierLaunch: Story = {
  render: () => createPageStory(
    spawnedAgentWithoutSession.routePath,
    "orchestratorWithQuestion",
    {
      snapshot: stuckStartingOnForgetMachineSnapshot(),
      forgetTransport: settledForgetTransport({ ...stuckForgetTarget, occurrenceId: "occurrence-earlier-launch" }, "pane_closed"),
    },
  ),
};

export const DepartedForgetEarlierLaunch: Story = {
  render: () => createPageStory(
    spawnedAgentWithoutSession.routePath,
    "orchestratorWithQuestion",
    {
      snapshot: departedOnForgetMachineSnapshot(),
      forgetTransport: settledForgetTransport({ ...stuckForgetTarget, occurrenceId: "occurrence-earlier-launch" }, "pane_closed"),
    },
  ),
};

function MachineNamingFixturePage(): React.JSX.Element {
  const source = useMemo(() => {
    const snapshot = createFixtureSnapshot("allLive");
    const feeds = snapshot.feeds.map((feed) => ({
      ...feed,
      machineName: feed.machine === "foundry" ? "Workshop" : "Office host",
    }));
    return new FixtureFleetSource("allLive", { ...snapshot, feeds });
  }, []);
  useEffect(() => {
    const rename = (): void => {
      const snapshot = source.snapshot();
      const feeds = snapshot.feeds.map((feed) => feed.machine === "foundry" ? { ...feed, machineName: "New workshop" } : feed);
      source.push({ ...snapshot, feeds });
    };
    window.addEventListener("fixture-rename-machine", rename);
    return () => window.removeEventListener("fixture-rename-machine", rename);
  }, [source]);
  return createPageStory("/agents/session-sanity-mailer", "allLive", { fleetSource: source });
}

export const MachineNamingFixture: Story = {
  render: () => <MachineNamingFixturePage />,
};
