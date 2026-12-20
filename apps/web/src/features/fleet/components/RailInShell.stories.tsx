import { useState } from "react";

import type { Meta, StoryObj } from "@storybook/react-vite";

import { fleetParentRefKey } from "@cairn/contract";

import { FleetRail } from "./FleetRail.js";
import { RailResizeHandle } from "./RailResizeHandle.js";
import { MachineFeedsStrip } from "../../../shared/components/MachineFeedsStrip.js";
import { Shell } from "../../../app/layout/Shell.js";
import { CenterEmpty } from "../../../app/components/CenterEmpty.js";
import { reduceFleetMessage } from "../../../shared/fleet/liveMapper.js";
import type { FleetSnapshot } from "../../../shared/fleet/model.js";
import { selectionForRow, type AgentSelection } from "../../../shared/fleet/selection.js";
import { railBandThresholds, railWidthBounds } from "../../../shared/railWidth.js";
import { webConfig } from "../../../app/config.js";
import { createRailWidthStore } from "../state/useRailWidthStore.js";
import type { RailWidthStorage } from "../../../shared/railWidth.js";
import type { AgentRow, MachineFeed } from "../types.js";

const meta = {
  title: "Fleet/RailInShell",
  component: Shell,
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta<typeof Shell>;

export default meta;

type Story = StoryObj<typeof meta>;

const staleTimestamp = "2026-09-02T20:41:00.000Z";

/** A story lane names the machine its parent runs on, which the rail groups it under. */
function under(parentName: string, parentMachine: string): Pick<AgentRow, "parentId" | "parentRef"> {
  return {
    parentId: `name:${parentName}`,
    parentRef: { kind: "name", node: parentMachine, name: parentName },
  };
}

function groupOf(parentMachine: string, parentName: string): string {
  return fleetParentRefKey({ kind: "name", node: parentMachine, name: parentName });
}

// The quarry group stays collapsed so the full band has a rollup line to show.
const expandedGroupIds = [groupOf("orbit", "atlas-orchestrator")];

const crowdedRows: AgentRow[] = [
  {
    id: "atlas-orch",
    name: "atlas-orchestrator",
    machine: "orbit",
    parentId: null,
    sessionId: "session-atlas-orch",
    paneId: "pane-atlas-orch",
    questionId: null,
    liveness: "live",
    assignment: "waiting",
    quietSeconds: 12,
    asOf: null,
    feed: "live",
  },
  {
    id: "reconcile-lane",
    name: "reconcile-cross-machine-session-lease-state-before-reattachment",
    machine: "foundry",
    ...under("atlas-orchestrator", "orbit"),
    sessionId: "session-reconcile-lane",
    paneId: "pane-reconcile-lane",
    questionId: null,
    liveness: "unknown",
    assignment: "question",
    quietSeconds: null,
    asOf: staleTimestamp,
    feed: "dropped",
  },
  {
    id: "billing-webhooks",
    name: "billing-webhooks",
    machine: "orbit",
    ...under("atlas-orchestrator", "orbit"),
    sessionId: "session-billing-webhooks",
    paneId: "pane-billing-webhooks",
    questionId: null,
    liveness: "live",
    assignment: "waiting",
    quietSeconds: 41,
    asOf: null,
    feed: "live",
  },
  {
    id: "invoice-retry",
    name: "invoice-retry",
    machine: "orbit",
    ...under("atlas-orchestrator", "orbit"),
    sessionId: "session-invoice-retry",
    paneId: "pane-invoice-retry",
    questionId: null,
    liveness: "pending",
    assignment: "waiting",
    quietSeconds: null,
    asOf: null,
    feed: "live",
  },
  {
    id: "quarry-parent",
    name: "quarry-parent",
    machine: "quarry",
    parentId: null,
    sessionId: "session-quarry-parent",
    paneId: "pane-quarry-parent",
    questionId: null,
    liveness: "live",
    assignment: "waiting",
    quietSeconds: null,
    asOf: staleTimestamp,
    feed: "unreachable",
    isParentStub: true,
  },
  {
    id: "quarry-child",
    name: "quarry-child",
    machine: "quarry",
    ...under("quarry-parent", "quarry"),
    sessionId: "session-quarry-child",
    paneId: "pane-quarry-child",
    questionId: null,
    liveness: "unknown",
    assignment: "blocked",
    quietSeconds: null,
    asOf: staleTimestamp,
    feed: "unreachable",
  },
];

const crowdedFeeds: MachineFeed[] = [
  { machine: "orbit", feed: "live", since: null },
  { machine: "foundry", feed: "dropped", since: "16:41" },
];

function CenterSlot(): React.JSX.Element {
  return (
    <div className="flex min-h-12 items-center px-4 py-3 text-step--1 text-ink-2">
      center slot
    </div>
  );
}

function RailAtWidth({ railWidth }: { railWidth: number }): React.JSX.Element {
  return (
    <div className="h-[720px] w-[1280px] bg-bg">
      <Shell
        center={<CenterSlot />}
        rail={
          <FleetRail
            expandedGroupIds={expandedGroupIds}
            machineFeeds={crowdedFeeds}
            railWidth={railWidth}
            rows={crowdedRows}
          />
        }
        railWidth={railWidth}
      />
    </div>
  );
}

const groupHeaderShellExpansionId = groupOf("orbit", "atlas-orchestrator");

function GroupHeaderShell({
  initiallyExpanded,
  railWidth,
}: Readonly<{
  initiallyExpanded: boolean;
  railWidth: number;
}>): React.JSX.Element {
  const [expandedGroupIds, setExpandedGroupIds] = useState<string[]>(() => (
    initiallyExpanded ? [groupHeaderShellExpansionId] : []
  ));
  const [selection, setSelection] = useState<AgentSelection | null>(null);

  const handleGroupToggle = (groupId: string, isExpanded: boolean): void => {
    setExpandedGroupIds((currentGroupIds) => {
      const nextGroupIds = new Set(currentGroupIds);
      if (isExpanded) {
        nextGroupIds.add(groupId);
      } else {
        nextGroupIds.delete(groupId);
      }
      return [...nextGroupIds];
    });
  };

  return (
    <div className="h-[720px] w-[1280px] bg-bg">
      <Shell
        center={<CenterSlot />}
        rail={(
          <FleetRail
            expandedGroupIds={expandedGroupIds}
            machineFeeds={crowdedFeeds}
            onAgentSelect={(nextSelection) => setSelection(nextSelection)}
            onGroupToggle={handleGroupToggle}
            railWidth={railWidth}
            rows={crowdedRows}
            selection={selection}
          />
        )}
        railWidth={railWidth}
      />
    </div>
  );
}

// The story keeps its width in memory so opening it never writes the running
// app's rail width key to the reader's browser.
const storyRailWidthEntries = new Map<string, string>();
const storyRailWidthStorage: RailWidthStorage = {
  getItem: (key) => storyRailWidthEntries.get(key) ?? null,
  setItem: (key, value) => {
    storyRailWidthEntries.set(key, value);
  },
};

const useStoryRailWidthStore = createRailWidthStore(storyRailWidthStorage);

function seededStoryStorage(storedWidth: number): RailWidthStorage {
  const entries = new Map<string, string>([[webConfig.railWidthStorageKey, String(storedWidth)]]);
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
  };
}

const useWideStoredRailWidthStore = createRailWidthStore(
  seededStoryStorage(railWidthBounds.maximum),
);

function ResizableRail(): React.JSX.Element {
  const railWidthControls = {
    width: useStoryRailWidthStore((state) => state.width),
    setWidth: useStoryRailWidthStore((state) => state.setWidth),
    resetWidth: useStoryRailWidthStore((state) => state.resetWidth),
  };
  return (
    <div className="h-[720px] w-[1280px] bg-bg">
      <Shell
        center={<CenterSlot />}
        rail={
          <FleetRail
            expandedGroupIds={expandedGroupIds}
            machineFeeds={crowdedFeeds}
            railWidth={railWidthControls.width}
            rows={crowdedRows}
          />
        }
        railHandle={<RailResizeHandle {...railWidthControls} />}
        railWidth={railWidthControls.width}
      />
    </div>
  );
}

export const AtDefaultWidth: Story = {
  render: () => <RailAtWidth railWidth={railWidthBounds.default} />,
};

export const AtMiddleWidth: Story = {
  render: () => <RailAtWidth railWidth={railBandThresholds.middleFrom} />,
};

export const AtNarrowWidth: Story = {
  render: () => <RailAtWidth railWidth={railWidthBounds.minimum} />,
};

export const GroupHeaderFullExpanded: Story = {
  render: () => <GroupHeaderShell initiallyExpanded railWidth={railWidthBounds.default} />,
};

export const GroupHeaderFullCollapsed: Story = {
  render: () => <GroupHeaderShell initiallyExpanded={false} railWidth={railWidthBounds.default} />,
};

export const GroupHeaderNarrowExpanded: Story = {
  render: () => <GroupHeaderShell initiallyExpanded railWidth={railWidthBounds.minimum} />,
};

export const GroupHeaderNarrowCollapsed: Story = {
  render: () => <GroupHeaderShell initiallyExpanded={false} railWidth={railWidthBounds.minimum} />,
};

export const AtMaximumWidth: Story = {
  render: () => <RailAtWidth railWidth={railWidthBounds.maximum} />,
};

export const Resizable: Story = {
  render: () => <ResizableRail />,
};

function NarrowViewportRail(): React.JSX.Element {
  const railWidthControls = {
    width: useWideStoredRailWidthStore((state) => state.width),
    setWidth: useWideStoredRailWidthStore((state) => state.setWidth),
    resetWidth: useWideStoredRailWidthStore((state) => state.resetWidth),
  };
  return (
    <div className="h-[720px] w-[400px] bg-bg" data-story-viewport="400">
      <Shell
        center={<CenterSlot />}
        rail={
          <FleetRail
            expandedGroupIds={expandedGroupIds}
            machineFeeds={crowdedFeeds}
            railWidth={railWidthControls.width}
            rows={crowdedRows}
          />
        }
        railHandle={<RailResizeHandle {...railWidthControls} />}
        railWidth={railWidthControls.width}
      />
    </div>
  );
}

export const AtNarrowViewport: Story = {
  render: () => <NarrowViewportRail />,
};

function UnmountableRail(): React.JSX.Element {
  const [isHandleMounted, setIsHandleMounted] = useState(true);
  const railWidthControls = {
    width: useStoryRailWidthStore((state) => state.width),
    setWidth: useStoryRailWidthStore((state) => state.setWidth),
    resetWidth: useStoryRailWidthStore((state) => state.resetWidth),
  };
  return (
    <div className="h-[720px] w-[1280px] bg-bg">
      <Shell
        center={<CenterSlot />}
        headerContent={
          <button
            className="text-step--1"
            data-testid="unmount-rail-handle"
            type="button"
            onClick={() => setIsHandleMounted(false)}
          >
            hide handle
          </button>
        }
        rail={
          <FleetRail
            expandedGroupIds={expandedGroupIds}
            machineFeeds={crowdedFeeds}
            railWidth={railWidthControls.width}
            rows={crowdedRows}
          />
        }
        railHandle={isHandleMounted ? <RailResizeHandle {...railWidthControls} /> : null}
        railWidth={railWidthControls.width}
      />
    </div>
  );
}

export const UnmountDuringDrag: Story = {
  render: () => <UnmountableRail />,
};

const overflowingLaneCount = 30;
const overflowingRows: AgentRow[] = [
  {
    id: "atlas-orch",
    name: "atlas-orchestrator",
    machine: "orbit",
    parentId: null,
    sessionId: "session-atlas-orch",
    paneId: "pane-atlas-orch",
    questionId: null,
    liveness: "live",
    assignment: "waiting",
    quietSeconds: 12,
    asOf: null,
    feed: "live",
  },
  ...Array.from({ length: overflowingLaneCount }, (unusedValue, laneIndex): AgentRow => {
    const laneNumber = String(laneIndex + 1).padStart(2, "0");
    return {
      id: `lane-${laneNumber}`,
      name: `reconcile-lane-${laneNumber}`,
      machine: "orbit",
      ...under("atlas-orchestrator", "orbit"),
      sessionId: `session-lane-${laneNumber}`,
      paneId: `pane-lane-${laneNumber}`,
      questionId: null,
      liveness: "live",
      assignment: "waiting",
      quietSeconds: laneIndex * 7,
      asOf: null,
      feed: "live",
    };
  }),
];

const lastOverflowingRow = overflowingRows[overflowingRows.length - 1];
const lastRowSelection: AgentSelection | null = lastOverflowingRow?.sessionId == null
  ? null
  : selectionForRow({ ...lastOverflowingRow, sessionId: lastOverflowingRow.sessionId });

const overflowingFeeds: MachineFeed[] = [
  { machine: "orbit", feed: "live", since: null },
];

const availabilityFeeds: MachineFeed[] = [
  { machine: "orbit", feed: "live", since: null },
  { machine: "cedar", feed: "live", since: null },
  {
    machine: "first-boot",
    feed: "unreachable",
    since: staleTimestamp,
    unavailable: "never-connected",
    reason: "feed has not opened",
  },
  {
    machine: "offline-host",
    feed: "unreachable",
    since: staleTimestamp,
    unavailable: "offline",
    reason: "connector disconnected",
  },
  {
    machine: "revoked-host",
    feed: "unreachable",
    since: staleTimestamp,
    unavailable: "revoked",
    reason: "removed from registry",
  },
];

const availabilityRows: AgentRow[] = [{ ...crowdedRows[0]!, role: "orchestrator" }];

function OverflowingRail({ selection }: { selection: AgentSelection | null }): React.JSX.Element {
  return (
    <Shell
      bottomStrip={<MachineFeedsStrip feeds={overflowingFeeds} />}
      center={<CenterSlot />}
      rail={(
        <FleetRail
          expandedGroupIds={[groupOf("orbit", "atlas-orchestrator")]}
          machineFeeds={overflowingFeeds}
          railWidth={railWidthBounds.default}
          rows={overflowingRows}
          selection={selection}
        />
      )}
      railWidth={railWidthBounds.default}
    />
  );
}

export const OverflowingWithLastRowSelected: Story = {
  render: () => <OverflowingRail selection={lastRowSelection} />,
};

export const OverflowingWithNothingSelected: Story = {
  render: () => <OverflowingRail selection={null} />,
};

function MachineAvailabilityFleet(): React.JSX.Element {
  return (
    <Shell
      bottomStrip={<MachineFeedsStrip feeds={availabilityFeeds} />}
      center={<div className="p-8 text-ink-3">Fleet availability</div>}
      rail={(
        <FleetRail
          expandedGroupIds={expandedGroupIds}
          machineFeeds={availabilityFeeds}
          railWidth={railWidthBounds.default}
          rows={availabilityRows}
        />
      )}
      railWidth={railWidthBounds.default}
    />
  );
}

export const AllMachineAvailabilityStates: Story = {
  render: () => <MachineAvailabilityFleet />,
};

const mismatchObservedAt = "2026-09-02T20:45:00.000Z";

/** Built through the live reducer, so the rows are what the browser keeps, not a hand-picked list. */
function versionMismatchSnapshots(): { beforeRefusal: FleetSnapshot; afterRefusal: FleetSnapshot } {
  let snapshot: FleetSnapshot = {
    agents: [],
    feeds: [],
    departures: [],
    transport: { state: "live", since: null, reason: null },
  };
  for (const machine of ["orbit", "behind-host"]) {
    snapshot = reduceFleetMessage(
      snapshot,
      { type: "agent.feed.status", nodeId: machine, status: "feed-available" },
      staleTimestamp,
    );
  }
  for (const [machine, agentName] of [
    ["orbit", "atlas-orchestrator"],
    ["behind-host", "behind-orchestrator"],
    ["behind-host", "behind-lane"],
  ] as const) {
    snapshot = reduceFleetMessage(snapshot, {
      type: "agent.state",
      occurrenceId: `occurrence-${agentName}`,
      nodeId: machine,
      agentId: agentName,
      name: agentName,
      sessionId: `session-${agentName}`,
      paneId: `pane-${agentName}`,
      parentAgentId: null,
      questionId: null,
      state: "running",
    }, staleTimestamp);
  }
  const beforeRefusal = snapshot;
  snapshot = reduceFleetMessage(snapshot, {
    type: "agent.feed.status",
    nodeId: "behind-host",
    status: "feed-unavailable",
    unavailable: "version-mismatch",
    reason: "connector protocol version 8 is not 9",
    versionMismatch: {
      connector: { protocolVersion: 8, build: "a1b2c3d" },
      plane: { protocolVersion: 9, build: "e4f5a6b" },
    },
  }, mismatchObservedAt);
  snapshot = reduceFleetMessage(snapshot, {
    type: "agent.feed.status",
    nodeId: "dark-host",
    status: "feed-unavailable",
    reason: "feed closed",
  }, mismatchObservedAt);
  return { beforeRefusal, afterRefusal: snapshot };
}

function VersionMismatchFleet({ snapshot }: { snapshot: FleetSnapshot }): React.JSX.Element {
  return (
    <Shell
      bottomStrip={<MachineFeedsStrip feeds={snapshot.feeds} />}
      center={<CenterEmpty feeds={snapshot.feeds} />}
      rail={(
        <FleetRail
          machineFeeds={snapshot.feeds}
          railWidth={railWidthBounds.default}
          rows={snapshot.agents}
        />
      )}
      railWidth={railWidthBounds.default}
    />
  );
}

export const VersionMismatchMachineBeforeRefusal: Story = {
  render: () => <VersionMismatchFleet snapshot={versionMismatchSnapshots().beforeRefusal} />,
};

export const VersionMismatchBesideUnreachable: Story = {
  render: () => <VersionMismatchFleet snapshot={versionMismatchSnapshots().afterRefusal} />,
};

function CollapsedOnArrivalRail(): React.JSX.Element {
  const [openGroupIds, setOpenGroupIds] = useState<string[]>([]);
  return (
    <Shell
      bottomStrip={<MachineFeedsStrip feeds={overflowingFeeds} />}
      center={<CenterSlot />}
      rail={(
        <FleetRail
          expandedGroupIds={openGroupIds}
          machineFeeds={overflowingFeeds}
          railWidth={railWidthBounds.default}
          rows={overflowingRows}
          selection={lastRowSelection}
          onGroupToggle={(groupId) => {
            setOpenGroupIds((currentGroupIds) => currentGroupIds.includes(groupId)
              ? currentGroupIds.filter((openGroupId) => openGroupId !== groupId)
              : [...currentGroupIds, groupId]);
          }}
        />
      )}
      railWidth={railWidthBounds.default}
    />
  );
}

export const CollapsedGroupOnArrival: Story = {
  render: () => <CollapsedOnArrivalRail />,
};

/** An agent with the launch values the rail shortens. */
function rowStylesAgent(id: string, overrides: Partial<AgentRow>): AgentRow {
  return {
    id,
    name: id,
    machine: "orbit",
    parentId: null,
    sessionId: `session-${id}`,
    paneId: `pane-${id}`,
    questionId: null,
    liveness: "idle",
    assignment: "waiting",
    quietSeconds: 90,
    asOf: null,
    feed: "live",
    agentKind: "claude",
    model: "claude-opus-5-5",
    effort: "medium",
    ...overrides,
  };
}

function rowStylesLane(id: string, overrides: Partial<AgentRow>): AgentRow {
  return rowStylesAgent(id, { ...under("claude-cairn-orch", "orbit"), ...overrides });
}

const rowStylesRows: AgentRow[] = [
  rowStylesAgent("claude-cairn-orch", {
    role: "orchestrator",
    effort: "high",
    quietSeconds: 30,
  }),
  rowStylesLane("cairn-cli-cai-2600", { liveness: "live", assignment: "working", quietSeconds: 4 }),
  rowStylesLane("pwa-cai-2566", { assignment: "question", questionId: "question-pwa-cai-2566" }),
  rowStylesLane("codex-cairn-orch", { agentKind: "codex", model: "gpt-6.1-sol", effort: "xhigh" }),
  rowStylesLane("pwa-cai-2565", { assignment: "blocked", quietSeconds: 600 }),
  rowStylesLane("pwa-cai-2569", { quietSeconds: 300 }),
];

function RowStylesRail({
  railWidth,
  selectedSession = "session-codex-cairn-orch",
}: {
  railWidth: number;
  selectedSession?: string;
}): React.JSX.Element {
  return (
    <div className="h-[900px] w-[1280px] bg-bg">
      <Shell
        center={<CenterSlot />}
        rail={
          <FleetRail
            expandedGroupIds={[groupOf("orbit", "claude-cairn-orch")]}
            machineFeeds={[{ machine: "orbit", feed: "live", since: null }]}
            railWidth={railWidth}
            rows={rowStylesRows}
            selection={{ sessionId: selectedSession }}
          />
        }
        railWidth={railWidth}
      />
    </div>
  );
}

/** Separators between rows, and the needs-you tint on a question and a block. */
export const RowStylesAtDefaultWidth: Story = {
  render: () => <RowStylesRail railWidth={railWidthBounds.default} />,
};

export const RowStylesAt400: Story = {
  render: () => <RowStylesRail railWidth={400} />,
};

/** A selected row that waits on a question shows as selected, not tinted. */
export const RowStylesSelectedNeedsYou: Story = {
  render: () => <RowStylesRail railWidth={400} selectedSession="session-pwa-cai-2566" />,
};
