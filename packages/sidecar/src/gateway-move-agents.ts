import type { GatewayMoveAgentsRequestMessage, GatewayMoveAgentsResultMessage } from "@cairn/contract";
import { GATEWAY_ROUTE_LABEL, type LaunchRoutes, type RawAgentSnapshot } from "@cairn/contract/fleet";
import type { FeedConsumer } from "./feed/index.ts";
import { agentKindForSnapshot, displayNameForSnapshot, usableSessionId } from "./feed/mapping.ts";
import type { RouterDispositionTable } from "./router/router.ts";

type Entry = NonNullable<GatewayMoveAgentsRequestMessage["busy"]>[number];
type Stopped = Extract<GatewayMoveAgentsResultMessage["result"], { kind: "stopped" }>["agents"][number];
type Listed = ReadonlyMap<string, readonly RawAgentSnapshot[] | undefined>;

type Options = Readonly<{
  feed: Pick<FeedConsumer, "listedAgents">;
  routesFor: (nodeId: string) => LaunchRoutes | undefined;
  /** Every machine of the fleet, the host included. */
  members: () => readonly string[];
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
  // Gemini's gateway has its own label, so any configured route of its counts.
  if (route?.route === "configured" && kind !== "gemini" && route.label !== GATEWAY_ROUTE_LABEL) return undefined;
  return "not-known";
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
    for (const snapshot of snapshots ?? []) {
      const state = snapshot.agent_status;
      if (state === "idle" || state === "done") continue;
      const route = routeOf(snapshot, routesFor(machine));
      if (route === undefined) continue;
      (state === "unknown" ? notKnown : busy).push({ ...entryOf(machine, snapshot), state, route });
    }
  }
  return { kind: "busy", busy, notKnown, machines: unlisted(listed) };
}

const unlisted = (listed: Listed): string[] => [...listed].flatMap(([machine, snapshots]) => snapshots === undefined ? [machine] : []);

/** Why a person has to look at an agent that was busy; undefined for a Codex agent that still runs, which finishes its turn. */
function reasonFor(earlier: Entry, snapshots: readonly RawAgentSnapshot[] | undefined): Stopped["reason"] | undefined {
  if (snapshots === undefined) return "machine-not-known";
  const now = snapshots.find((snapshot) => snapshot.terminal_id === earlier.agentId);
  if (now === undefined) return "gone";
  const sessionId = usableSessionId(now);
  // The same terminal with another CLI or conversation is a new process, so the busy turn was cut.
  if (kindOf(now) !== earlier.kind || (sessionId !== undefined && earlier.sessionId !== undefined && sessionId !== earlier.sessionId)) return "restarted";
  if (earlier.kind === "codex") return undefined;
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
    // An agent row without a CLI is a plain shell.
    const listed: Listed = new Map([...new Set(members())].map((machine) =>
      [machine, feed.listedAgents(machine)?.filter((snapshot) => kindOf(snapshot) !== "")]));
    context.send({ type: "gateway.move.agents.result", requestId,
      result: busy === undefined ? busyNow(listed, routesFor) : stoppedSince(busy, listed) });
  } };
}
