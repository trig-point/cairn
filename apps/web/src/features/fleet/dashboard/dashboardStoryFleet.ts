import type { ChatTranscriptTransport, TranscriptReadOutcome } from "../../chat/index.ts";
import { ChatTranscriptStore } from "../../chat/index.ts";
import type { AgentRow, FleetSnapshot, MachineFeed } from "../../../shared/fleet/model.ts";

/** When the Beehive's feed dropped, so the story reads the same on every run. */
const BEEHIVE_DROPPED_SINCE = "2026-10-10T13:05:00.000Z";

function storyAgent(name: string, machine: string, overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    id: `term-${name}`,
    name,
    agentName: name,
    machine,
    parentId: null,
    sessionId: `session-${name}`,
    paneId: `pane-${name}`,
    questionId: null,
    liveness: "live",
    assignment: "waiting",
    quietSeconds: 5,
    asOf: null,
    feed: "live",
    agentKind: "claude",
    harness: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    ...overrides,
  };
}

function storyLane(name: string, machine: string, parent: string, overrides: Partial<AgentRow> = {}): AgentRow {
  return storyAgent(name, machine, {
    role: "lane",
    parentId: `name:${parent}`,
    parentRef: { kind: "name", node: "mac", name: parent },
    ...overrides,
  });
}

/** The design's fleet: three orchestrators with lanes, one agent with none, a Beehive whose feed dropped. */
function dashboardStoryRows(): AgentRow[] {
  return [
    storyAgent("claude-cairn-orch", "mac", { role: "orchestrator", quietSeconds: 8 }),
    storyLane("cairn-web-cai-2566", "mac", "claude-cairn-orch", { quietSeconds: 3 }),
    storyLane("cairn-web-cai-2568", "mac", "claude-cairn-orch", {
      sessionId: null,
      liveness: "starting",
      quietSeconds: null,
      startingSeconds: 18,
      occurrenceId: "occurrence-cairn-web-cai-2568",
    }),
    storyLane("codex-cairn-orch", "mac", "claude-cairn-orch", {
      agentKind: "codex",
      harness: "codex",
      model: "gpt-sol",
      liveness: "idle",
      quietSeconds: 1_260,
    }),
    storyLane("cairn-web-cai-2565", "jetliner", "claude-cairn-orch", {
      liveness: "unknown",
      assignment: "question",
      questionId: "question-cairn-web-cai-2565",
      quietSeconds: 240,
    }),
    storyLane("cairn-web-cai-2567", "jetliner", "claude-cairn-orch", {
      liveness: "unknown",
      assignment: "blocked",
      quietSeconds: 60,
    }),
    storyAgent("claude-onboarding-orch", "mac", { role: "orchestrator", liveness: "idle", quietSeconds: 3_420 }),
    storyLane("onboarding-m1-smoke", "m1", "claude-onboarding-orch", { quietSeconds: 12 }),
    storyLane("onboarding-beehive-join", "beehive", "claude-onboarding-orch", {
      feed: "dropped",
      quietSeconds: null,
      asOf: BEEHIVE_DROPPED_SINCE,
    }),
    storyAgent("pwa-orch", "mac", { role: "orchestrator", quietSeconds: 20 }),
    storyLane("design-muse", "mac", "pwa-orch", { quietSeconds: 4 }),
    storyAgent("scratch-grok", "mac", { liveness: "idle", quietSeconds: 7_200 }),
  ];
}

function dashboardStoryFeeds(): MachineFeed[] {
  const transcripts = ["transcript.read"] as const;
  return [
    { machine: "mac", feed: "live", since: null, actionCapabilities: [...transcripts] },
    { machine: "jetliner", feed: "live", since: null, actionCapabilities: [...transcripts] },
    { machine: "m1", feed: "live", since: null, actionCapabilities: [...transcripts] },
    { machine: "beehive", feed: "dropped", since: BEEHIVE_DROPPED_SINCE, actionCapabilities: [...transcripts] },
  ];
}

export function dashboardStorySnapshot(): FleetSnapshot {
  return {
    agents: dashboardStoryRows(),
    feeds: dashboardStoryFeeds(),
    departures: [],
    transport: { state: "live", since: null, reason: null },
  };
}

/** Each agent's last line, as its transcript would end. */
const dashboardStoryLines: ReadonlyMap<string, string> = new Map([
  ["claude-cairn-orch", "Dispatched cairn-web-cai-2565; watching its status file."],
  ["cairn-web-cai-2566", "Running pnpm --filter @cairn/web test (412 of 2052)"],
  ["codex-cairn-orch", "Premise probe done: both paths resolve at 964e043f."],
  ["claude-onboarding-orch", "Runbook step 4 verified on the M1. Waiting for the Beehive."],
  ["onboarding-m1-smoke", "Spawned test agent on jetliner in 4.2s."],
  ["pwa-orch", "Four design lanes running."],
  ["design-muse", "Rendering foldable-dashboard.html at 984x1092"],
  ["scratch-grok", "Done. The config file parses."],
]);

function transcriptFor(sessionId: string): TranscriptReadOutcome {
  const name = sessionId.replace(/^session-/u, "");
  const line = dashboardStoryLines.get(name);
  return {
    kind: "page",
    items: line === undefined ? [] : [{
      kind: "agent",
      itemId: `${sessionId}-reply`,
      revision: 1,
      recordedAt: null,
      text: line,
      clip: { clipped: false },
      abandoned: false,
    }],
    cursor: "older",
    reachedEnd: true,
  };
}

/** A transcript connection that answers every read with the agent's story line. */
export function dashboardStoryTranscripts(): ChatTranscriptTransport {
  let reads = 0;
  return {
    store: new ChatTranscriptStore(),
    readTranscript: (request, onSettle) => {
      reads += 1;
      queueMicrotask(() => onSettle(transcriptFor(request.sessionId)));
      return `story-read-${String(reads)}`;
    },
  };
}
