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
    assignment: "working",
    quietSeconds: null,
    asOf: null,
    feed: "live",
    agentKind: "claude",
    harness: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    cwd: "/srv/dev/cairn",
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

const codexLaunch = { agentKind: "codex", harness: "codex", model: "gpt-6-luna", effort: "max" } as const;

/** The approved overview design's fleet: twelve agents on four machines, one in every state the page draws. */
function overviewStoryRows(): AgentRow[] {
  return [
    storyAgent("claude-cairn-orch", "mac", { role: "orchestrator" }),
    storyLane("cairn-web-cai-2565", "jetliner", "claude-cairn-orch", {
      assignment: "question",
      questionId: "question-cairn-web-cai-2565",
      quietSeconds: 240,
      cwd: "/srv/agents/cairn-wt/cai-2565",
    }),
    storyLane("cairn-web-cai-2567", "m1", "claude-cairn-orch", {
      ...codexLaunch,
      assignment: "blocked",
      quietSeconds: 60,
      cwd: "/srv/cairn-wt/cai-2567",
    }),
    storyLane("cairn-web-cai-2568", "m1", "claude-cairn-orch", {
      sessionId: null,
      liveness: "starting",
      assignment: "unknown",
      inputUnknownReason: "inference-unavailable",
      startingSeconds: 18,
      occurrenceId: "occurrence-cairn-web-cai-2568",
      cwd: "/srv/cairn-wt/cai-2568",
    }),
    storyLane("cairn-web-cai-2566", "jetliner", "claude-cairn-orch", { ...codexLaunch, cwd: "/srv/agents/cairn-wt/cai-2566" }),
    storyLane("codex-cairn-orch", "mac", "claude-cairn-orch", {
      agentKind: "codex",
      harness: "codex",
      model: "gpt-6.1-sol",
      effort: "xhigh",
      liveness: "idle",
      assignment: "waiting",
      quietSeconds: 1_260,
    }),
    storyAgent("claude-onboarding-orch", "mac", { role: "orchestrator", liveness: "idle", assignment: "waiting", quietSeconds: 3_420 }),
    storyLane("onboarding-m1-smoke", "m1", "claude-onboarding-orch", { model: "claude-sonnet-5-5", cwd: "/srv/cairn" }),
    storyLane("onboarding-beehive-join", "beehive", "claude-onboarding-orch", {
      ...codexLaunch,
      assignment: "waiting",
      feed: "dropped",
      asOf: BEEHIVE_DROPPED_SINCE,
      cwd: "/srv/cairn",
    }),
    storyAgent("pwa-orch", "mac", { role: "orchestrator" }),
    storyLane("design-muse", "mac", "pwa-orch", {
      agentKind: "muse",
      harness: "muse",
      model: "muse-spark-1.3",
      effort: "xhigh",
      cwd: "/srv/dev/.orchestration/fold-design",
    }),
    storyAgent("scratch-grok", "jetliner", {
      harness: "grok",
      model: "grok-4.7",
      effort: "default",
      liveness: "idle",
      assignment: "waiting",
      quietSeconds: 7_200,
      cwd: "/srv/scratch",
    }),
  ];
}

function overviewStoryFeeds(): MachineFeed[] {
  const transcripts = ["transcript.read"] as const;
  return [
    { machine: "mac", feed: "live", since: null, actionCapabilities: [...transcripts] },
    { machine: "jetliner", feed: "live", since: null, actionCapabilities: [...transcripts] },
    { machine: "m1", feed: "live", since: null, actionCapabilities: [...transcripts] },
    { machine: "beehive", feed: "dropped", since: BEEHIVE_DROPPED_SINCE, actionCapabilities: [...transcripts] },
  ];
}

export function overviewStorySnapshot(): FleetSnapshot {
  return {
    agents: overviewStoryRows(),
    feeds: overviewStoryFeeds(),
    departures: [],
    transport: { state: "live", since: null, reason: null },
  };
}
