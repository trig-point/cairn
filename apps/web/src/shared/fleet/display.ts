import type { LeaseState } from "../../features/lease/state.ts";
import { applyFeeds, dropUnreachable, fleetForDisplay, needsYouForDisplay } from "./derive.ts";
import type { AgentRow, FleetSnapshot, MachineFeed, NeedsYouItem, SessionAgentRow } from "./model.ts";

/** The picture the screens draw: the held rows during a drop, the live rows otherwise. */
export interface DisplayPicture {
  readonly picture: FleetSnapshot;
  readonly attentionItems: readonly NeedsYouItem[];
}

let heldHostMachine: string | undefined;

export function displayForSnapshot(snapshot: FleetSnapshot): DisplayPicture {
  const hostMachine = snapshot.feeds.find((feed) => feed.isHost === true)?.machine;
  if (snapshot.transport.state === "unauthenticated" || (heldHostMachine !== undefined && hostMachine !== heldHostMachine)) {
    heldConnection = undefined; heldLeases.clear();
  }
  heldHostMachine = hostMachine ?? heldHostMachine;
  return {
    picture: dropUnreachable(applyFeeds(fleetForDisplay(snapshot))),
    attentionItems: needsYouForDisplay(snapshot),
  };
}

/**
 * Whether a machine may be acted on now: live only while the host answers on its live feed.
 * Waiting is a short drop whose notice has not shown yet; finished is once it has, or any
 * other refusal. Nothing may look different while waiting; the disabled look is finished's.
 */
export type ActPhase = "live" | "waiting" | "finished";

function mayActOnMachine(snapshot: FleetSnapshot | undefined, machine: string | null | undefined): boolean {
  if (snapshot === undefined || machine === null || machine === undefined || snapshot.transport.state !== "live") return false;
  if (snapshot.display?.heldMachines.includes(machine) === true) return false;
  const feed = snapshot.feeds.find((candidate) => candidate.machine === machine);
  return feed?.feed === "live" && feed.rosterPending !== true;
}

function actPhaseFor(snapshot: FleetSnapshot | undefined, machine: string | null | undefined): ActPhase {
  if (mayActOnMachine(snapshot, machine)) return "live";
  return snapshot?.transport.noticeDelay === "waiting" ? "waiting" : "finished";
}

/** The pane's phase, from the shown agent while its session is replaced. */
export function paneActPhase(snapshot: FleetSnapshot | undefined, agent: AgentRow | null | undefined, shown: SessionAgentRow | null | undefined): ActPhase {
  const target = agent ?? shown ?? null;
  if (target === null) return "finished";
  return target.feed === "live" ? actPhaseFor(snapshot, target.machine) : "finished";
}

/** The connection's own readings the page draws with; last live values while waiting. */
export type HeldConnection = { takeover: boolean; effortKeys: boolean; attachments: boolean; compact: boolean; commands: Readonly<Record<string, boolean>> };
let heldConnection: HeldConnection | undefined;
const heldLeases = new Map<string, LeaseState>();

export function recordConnectionReadings(readings: HeldConnection): void {
  heldConnection = readings;
}

export function connectionForDisplay(phase: ActPhase, live: HeldConnection): HeldConnection {
  if (phase === "live") heldConnection = live;
  return phase === "waiting" && heldConnection !== undefined ? heldConnection : live;
}

export function leaseForDisplay(phase: ActPhase, key: string, live: LeaseState): LeaseState {
  const held = heldWhileWaiting(heldLeases, phase, key, live);
  return phase === "waiting" && held === live ? { ...live, kind: "unclaimed", ownerId: null, reason: null, resumePending: false } : held;
}
export function heldWhileWaiting<T>(held: Map<string, T>, phase: ActPhase, key: string, live: T): T {
  if (phase === "live") held.set(key, live);
  return phase === "waiting" ? held.get(key) ?? live : live;
}
export function senderForPhase<T>(phase: ActPhase, make: () => T, refuse: T): T {
  return phase === "live" ? make() : refuse;
}

export function mayActWithKeys(snapshot: FleetSnapshot | undefined, machine: string, feed: MachineFeed | undefined): boolean {
  return mayActOnMachine(snapshot, machine) && feed?.actionCapabilities?.includes("pane.keys") === true;
}
