import type { FleetHealthSnapshotMessage } from "@cairn/contract";
import type { MachineFeed } from "../../../shared/fleet/model.ts";

export type ServiceReading = FleetHealthSnapshotMessage["readings"][number];
export type LaneReading = NonNullable<FleetHealthSnapshotMessage["laneCredentials"]>[number];
export type ReviewReading = NonNullable<FleetHealthSnapshotMessage["reviewCredentials"]>[number];
export type DiskReading = NonNullable<FleetHealthSnapshotMessage["disks"]>[number];
export type Evidence = { ageMs: number; expiresInMs: number };
export type HealthClock = { elapsedMs: number; hostCurrent: boolean };

export function healthClock(readings: readonly ServiceReading[], requestedAt: number, now: number, connected: boolean): HealthClock {
  const elapsedMs = Math.max(0, now - requestedAt);
  const host = readings.find(row => row.kind === "host");
  return { elapsedMs, hostCurrent: connected && host?.state === "live" && elapsedMs < host.expiresInMs };
}

export function evidenceCurrent(reading: Evidence, clock: HealthClock): boolean {
  return clock.hostCurrent && clock.elapsedMs < reading.expiresInMs;
}

export function memberFeedState(reading: ServiceReading, clock: HealthClock, feed: MachineFeed | undefined): ServiceReading["state"] {
  if (clock.hostCurrent && feed?.feed === "live" && feed.reason !== undefined) return "live";
  return evidenceCurrent(reading, clock) ? reading.state : "stale";
}

/** A machine the host has no disk row for counts as not read. */
export function memberDisks(snapshot: FleetHealthSnapshotMessage, nodeId: string): DiskReading[] {
  const own = (snapshot.disks ?? []).filter(row => row.nodeId === nodeId);
  return own.length > 0 ? own : [{ nodeId, name: nodeId, use: "state", ageMs: 0, expiresInMs: 0 }];
}

/** Undefined for a disk that was not read, or not recently. */
export function diskSpace(reading: DiskReading, clock: HealthClock): DiskReading["space"] {
  return evidenceCurrent(reading, clock) ? reading.space : undefined;
}

export function evidenceAge(reading: Evidence, clock: HealthClock): string {
  return ageLabel(reading.ageMs + clock.elapsedMs);
}

export function ageLabel(elapsedMs: number): string {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1_000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`;
}

export function laneSignInHelp(reading: LaneReading, clock: HealthClock): "claude" | "codex" | undefined {
  const login = reading.localSignIn;
  if (reading.setup === "present" && reading.qualification === "allowed" && reading.authMode === "own-login"
    && evidenceCurrent(reading, clock) && login?.state === "signed-out" && evidenceCurrent(login, clock)) {
    return reading.agent;
  }
  return undefined;
}

export function reviewSignInHelp(reading: ReviewReading, clock: HealthClock): "claude" | "codex" | undefined {
  if (reading.platform !== "supported" || reading.policy !== "allowed" || reading.version !== "qualified"
    || reading.login !== "unqualified" || !evidenceCurrent(reading, clock)) return undefined;
  if (reading.seat === "codex-gpt-6.2-sol" && reading.requiredAuthMode === "codex-chatgpt-file") return "codex";
  if ((reading.seat === "sonnet" || reading.seat === "conventions") && reading.requiredAuthMode === "claude-first-party") return "claude";
  return undefined;
}
