import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { parseDispatchRoster } from "@cairn/connector/dispatch-roster";
import { loadConfig, resolveDispatchRosterPath } from "@cairn/contract/config";
import { fleetParentRefFromWire, resolveFleetParentRef, stableAgentRef } from "@cairn/contract/fleet";
import type { PlaneConnection } from "@cairn/host-service/plane-client";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { parentOf } from "./lane-target.ts";
import { readFleetRoster, type FleetAgent } from "./managed-lane-start.ts";
import { awaitFeedSnapshot } from "./plane-feed-snapshot.ts";

export const LANE_PARENT_USAGE = "  cairn lane parent [--pane <id>]\n"
  + "  Prints who the agent in this pane is under now, as one JSON line. --pane defaults to HERDR_PANE_ID.";
const TIME_LIMIT_MILLISECONDS = 3_000;
const EXIT_UNREADABLE = 3;

/** Hooks test these words, so a new one is added and an old one is never reworded. */
type UnreadableReason = "no-pane" | "timeout" | "plane-unavailable" | "feed-unavailable" | "pane-not-listed"
  | "parent-links-unavailable" | "roster-unreadable" | "parent-unresolved" | "parent-name-ambiguous"
  | "agent-name-lost";
type Answer = Readonly<{ status: "parent"; name: string; machine: string }> | Readonly<{ status: "none" }>
  | Readonly<{ status: "unreadable"; reason: UnreadableReason }>;

export type LaneParentRuntime = Readonly<{
  print(line: string): void;
  warn(line: string): void;
  environment: NodeJS.ProcessEnv;
  signal?: AbortSignal | undefined;
  clock?: AdmissionClock | undefined;
  connect(signal: AbortSignal, report: (line: string) => void): Promise<Readonly<{ plane: PlaneConnection; nodeId: string }>>;
  readRosterPath?: (() => Promise<string>) | undefined;
}>;

const unreadable = (reason: UnreadableReason): Answer => ({ status: "unreadable", reason });

export async function runLaneParentCommand(args: readonly string[], runtime: LaneParentRuntime): Promise<number> {
  let pane;
  try { pane = parseArgs({ args: [...args], strict: true, options: { pane: { type: "string" } } }).values.pane; }
  catch (error) {
    runtime.warn(`cairn: invalid lane parent command: ${messageOf(error)}\n${LANE_PARENT_USAGE}`);
    return 2;
  }
  const answer = await withinLimit(runtime, pane ?? runtime.environment.HERDR_PANE_ID);
  runtime.print(JSON.stringify(answer));
  return answer.status === "unreadable" ? EXIT_UNREADABLE : 0;
}

async function withinLimit(runtime: LaneParentRuntime, pane: string | undefined): Promise<Answer> {
  if (pane === undefined || pane === "") return unreadable("no-pane");
  const limit = new AbortController();
  const signal = runtime.signal === undefined ? limit.signal : AbortSignal.any([runtime.signal, limit.signal]);
  let cancel = (): void => undefined;
  const timedOut = new Promise<Answer>(resolve => {
    cancel = (runtime.clock ?? admissionClock).schedule(() => { limit.abort(); resolve(unreadable("timeout")); }, TIME_LIMIT_MILLISECONDS);
  });
  try { return await Promise.race([timedOut, readParent(runtime, pane, signal)]); }
  finally { cancel(); }
}

async function readParent(runtime: LaneParentRuntime, pane: string, signal: AbortSignal): Promise<Answer> {
  let plane: PlaneConnection | undefined;
  try {
    const opened = await runtime.connect(signal, line => { runtime.warn(line); });
    plane = opened.plane;
    signal.throwIfAborted();
    await awaitFeedSnapshot(plane, { feedId: `lane-parent-feed-${randomUUID()}`, fenceId: `lane-parent-fence-${randomUUID()}`,
      nodeId: opened.nodeId, signal, onFeedError: message => new Error(`refused (${message.code})`) });
    const roster = readFleetRoster(plane.history(), opened.nodeId);
    if (roster.feed(opened.nodeId) !== "available") return unreadable("feed-unavailable");
    const [lane, earlier] = roster.agents.filter(agent => agent.nodeId === opened.nodeId && agent.paneId === pane);
    if (lane === undefined || earlier !== undefined) return unreadable("pane-not-listed");
    if (lane.parentLinksUnavailable === true) return unreadable("parent-links-unavailable");
    // As parentPlacement in the sidecar's start-placement.ts: without a proven key a link can be missed, so only a found one counts.
    const missable = lane.cairnAgentIdStatus === "unproven" || lane.cairnAgentIdStatus === "store-unreadable" || stableAgentRef(lane) === undefined;
    if (missable && lane.parentRef?.kind !== "cairn" && lane.parentRef?.kind !== "session") return unreadable("parent-links-unavailable");
    if (lane.parentRef === undefined && lane.parentAgentId === null) {
      // The connector stamps no roster parent on a row that lost its name, so nothing was read for it.
      return lane.agentName === undefined ? unreadable("agent-name-lost") : await noParent(runtime, lane);
    }
    const reference = lane.parentRef === undefined ? undefined : fleetParentRefFromWire(lane.parentRef);
    if (reference !== undefined && reference.kind !== "id" && roster.feed(reference.node) !== "available") return unreadable("feed-unavailable");
    const parent = parentOf(roster.agents, lane);
    // Without agentName the row's name is a placeholder that no agent answers to.
    if (parent?.agentName === undefined) return unreadable("parent-unresolved");
    const byName = resolveFleetParentRef(roster.agents, { kind: "name", node: parent.nodeId, name: parent.agentName });
    if (byName === undefined) return unreadable("parent-name-ambiguous");
    return { status: "parent", name: parent.agentName, machine: parent.nodeId };
  } catch (error) {
    runtime.warn(`cairn: lane parent: ${messageOf(error)}`);
    return unreadable("plane-unavailable");
    // A polite close waits on the host, and a stalled one would keep the process alive past the answer.
  } finally { plane?.close("terminate"); }
}

async function noParent(runtime: LaneParentRuntime, lane: FleetAgent): Promise<Answer> {
  // The plane does not carry the connector's unreadable-roster mark, so a broken roster looks like no parent there.
  try {
    const path = await (runtime.readRosterPath ?? (async () => {
      const config = await loadConfig({ environment: runtime.environment, onWarning: () => undefined });
      return resolveDispatchRosterPath(config.fleet.dispatchRosterPath, runtime.environment);
    }))();
    let ignored = false;
    parseDispatchRoster(await readFile(path, "utf8"), (_message, _error, name) => { ignored ||= name === lane.name; });
    return ignored ? unreadable("roster-unreadable") : { status: "none" };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { status: "none" };
    runtime.warn(`cairn: lane parent: ${messageOf(error)}`);
    return unreadable("roster-unreadable");
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
