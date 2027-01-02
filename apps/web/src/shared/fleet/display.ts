import { applyFeeds, dropUnreachable, fleetForDisplay, needsYouForDisplay } from "./derive.ts";
import type { AgentRow, FleetSnapshot, MachineFeed, NeedsYouItem, SessionAgentRow } from "./model.ts";

/** The picture the screens draw: the held rows during a drop, the live rows otherwise. */
export interface DisplayPicture {
  readonly picture: FleetSnapshot;
  readonly attentionItems: readonly NeedsYouItem[];
}

export function displayForSnapshot(snapshot: FleetSnapshot): DisplayPicture {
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

export function actPhaseFor(snapshot: FleetSnapshot | undefined, machine: string | null | undefined): ActPhase {
  if (mayActOnMachine(snapshot, machine)) return "live";
  return snapshot?.transport.noticeDelay === "waiting" ? "waiting" : "finished";
}

/** The pane's phase, from the shown agent while its session is replaced. */
export function paneActPhase(snapshot: FleetSnapshot | undefined, agent: AgentRow | null | undefined, shown: SessionAgentRow | null | undefined): ActPhase {
  const target = agent ?? shown ?? null;
  if (target === null) return "finished";
  return target.feed === "live" ? actPhaseFor(snapshot, target.machine) : "finished";
}

/**
 * The connection's own readings the page draws with. While waiting they keep their last live
 * values, so a socket close changes nothing the person sees; finished reads the live ones.
 */
export interface HeldConnection {
  readonly takeover: boolean;
  readonly effortKeys: boolean;
  readonly attachments: boolean;
}

let heldConnection: HeldConnection | undefined;

export function connectionForDisplay(phase: ActPhase, live: HeldConnection): HeldConnection {
  if (phase === "live") heldConnection = live;
  return phase === "waiting" && heldConnection !== undefined ? heldConnection : live;
}

/** The last live value for a key while waiting; the live value otherwise. */
export function heldWhileWaiting<T>(held: Map<string, T>, phase: ActPhase, key: string, live: T): T {
  if (phase === "live") held.set(key, live);
  return phase === "waiting" ? held.get(key) ?? live : live;
}

/** Builds a sender only in the live phase, so no sender can be had without the phase. */
export function senderForPhase<T>(phase: ActPhase, make: () => T, refuse: T): T {
  return phase === "live" ? make() : refuse;
}

export function mayActWithKeys(snapshot: FleetSnapshot | undefined, machine: string, feed: MachineFeed | undefined): boolean {
  return mayActOnMachine(snapshot, machine) && feed?.actionCapabilities?.includes("pane.keys") === true;
}
