import { displayedLiveness, type AgentStateMessage, type GatewayMoveAgentsRequestMessage, type GatewayMoveAgentsResultMessage } from "@cairn/contract";
import { type LaunchRoutes, type RawAgentSnapshot } from "@cairn/contract/fleet";
import type { FeedConsumer } from "./feed/index.ts";
import { agentKindForSnapshot, displayNameForSnapshot, usableSessionId } from "./feed/mapping.ts";
import type { RouterDispositionTable } from "./router/router.ts";

type Entry = NonNullable<GatewayMoveAgentsRequestMessage["busy"]>[number];
type Stopped = Extract<GatewayMoveAgentsResultMessage["result"], { kind: "stopped" }>["agents"][number];
type Agent = Readonly<{ snapshot: RawAgentSnapshot; message: AgentStateMessage | undefined }>;
type Listed = ReadonlyMap<string, readonly Agent[] | undefined>;

type Options = Readonly<{
  feed: Pick<FeedConsumer, "listedAgents">;
  routesFor: (nodeId: string) => LaunchRoutes | undefined;
  /** Every machine of the fleet, the host included; undefined when the host can't read who belongs to it. */
  members: () => readonly string[] | undefined;
}>;

const kindOf = (snapshot: RawAgentSnapshot): string => agentKindForSnapshot(snapshot) ?? snapshot.agent?.trim() ?? "";

/**
 * Undefined is an agent on its own sign-in, which a move doesn't touch. The host knows a route per machine and CLI,
 * not per process, so only a mark on the agent itself says "gateway".
 */
function routeOf(snapshot: RawAgentSnapshot, routes: LaunchRoutes | undefined): Entry["route"] {
  if (snapshot.paid_key !== undefined || snapshot.gemini_route === "gateway") return "gateway";
  const kind = agentKindForSnapshot(snapshot);
  const route = kind === undefined ? undefined : routes?.[kind];
  if (route?.route === "none") return undefined;
  return "not-known";
}

/**
 * What Cairn itself shows for the agent decides, not Herdr's raw status: undefined is at rest, and
 * "unknown" is anything Cairn can't say, a start it has seen nothing of included.
 */
function atWork(message: AgentStateMessage | undefined): Entry["state"] {
  if (message === undefined || message.state === "unknown") return "unknown";
  if (message.state === "running") return "working";
  if (message.state === "question" || message.state === "blocked") return "blocked";
  // A live run-and-notify run wakes the agent again, possibly in the middle of the move.
  if (message.state === "waiting") return message.activeRun === undefined ? undefined : "working";
  const shown = displayedLiveness({ liveness: message.state, hasWorked: message.hasWorked === true, inputReady: message.inputReady === true });
  return shown === "live" ? "working" : shown === "idle" ? undefined : "unknown";
}

function entryOf(machine: string, snapshot: RawAgentSnapshot): Entry {
  const sessionId = usableSessionId(snapshot);
  return { machine, agentId: snapshot.terminal_id, name: displayNameForSnapshot(snapshot), kind: kindOf(snapshot),
    ...(sessionId === undefined ? {} : { sessionId }) };
}

function busyNow(listed: Listed, routesFor: Options["routesFor"]): GatewayMoveAgentsResultMessage["result"] {
  const busy: Entry[] = [];
  const notKnown: Entry[] = [];
  for (const [machine, snapshots] of listed) {
    for (const { snapshot, message } of snapshots ?? []) {
      const state = atWork(message);
      if (state === undefined) continue;
      const route = routeOf(snapshot, routesFor(machine));
      if (route === undefined) continue;
      (state === "unknown" ? notKnown : busy).push({ ...entryOf(machine, snapshot), state, route });
    }
  }
  return { kind: "busy", busy, notKnown, machines: unlisted(listed) };
}

const unlisted = (listed: Listed): string[] => [...listed].flatMap(([machine, snapshots]) => snapshots === undefined ? [machine] : []);

/** Why a person has to look at an agent that was busy; undefined for a Codex agent known to be the same one, which finishes its turn. */
function reasonFor(earlier: Entry, snapshots: readonly Agent[] | undefined): Stopped["reason"] | undefined {
  if (snapshots === undefined) return "machine-not-known";
  const now = snapshots.find(({ snapshot }) => snapshot.terminal_id === earlier.agentId)?.snapshot;
  if (now === undefined) return "gone";
  const sessionId = usableSessionId(now);
  // The same terminal with another CLI or conversation is a new process, so the busy turn was cut.
  if (kindOf(now) !== earlier.kind || (sessionId !== undefined && earlier.sessionId !== undefined && sessionId !== earlier.sessionId)) return "restarted";
  // Restarted by hand, a Codex has no conversation yet, so only one ID on both sides says it is the same.
  if (earlier.kind === "codex") return sessionId !== undefined && sessionId === earlier.sessionId ? undefined : "restarted";
  return earlier.kind === "claude" ? "turn-cut" : "not-tried";
}

function stoppedSince(earlier: readonly Entry[], listed: Listed): GatewayMoveAgentsResultMessage["result"] {
  const agents = earlier.flatMap((entry): Stopped[] => {
    const reason = reasonFor(entry, listed.get(entry.machine));
    return reason === undefined ? [] : [{ ...entry, reason }];
  });
  return { kind: "stopped", agents, machines: unlisted(listed) };
}

export function gatewayMoveAgentsDisposition({ feed, routesFor, members }: Options): RouterDispositionTable["gateway.move.agents.request"] {
  return { kind: "handler", handle({ requestId, busy }, context) {
    const machines = members();
    if (machines === undefined) {
      context.send({ type: "gateway.move.agents.result", requestId, result: { kind: "fleet-not-read" } });
      return;
    }
    // An agent row without a CLI is a plain shell.
    const listed: Listed = new Map([...new Set(machines)].map((machine) =>
      [machine, feed.listedAgents(machine)?.filter(({ snapshot }) => kindOf(snapshot) !== "")]));
    context.send({ type: "gateway.move.agents.result", requestId,
      result: busy === undefined ? busyNow(listed, routesFor) : stoppedSince(busy, listed) });
  } };
}
