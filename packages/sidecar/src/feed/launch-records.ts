import { UNRECORDED_LAUNCH_VALUE, type AgentEffortLevel, type AgentPermissionMode } from "@cairn/contract";
import type { HarnessSwitchSource, RawObservedLaunch } from "@cairn/contract/fleet";

export type AgentLaunchRecord = Readonly<{
  /** The pane is created before the agent, so this key exists before any feed frame names it. */
  agentName: string;
  harness: string;
  model?: string;
  effort?: AgentEffortLevel;
  waitingStart?: Readonly<{ source: HarnessSwitchSource; workingDirectory: string; permissionMode: AgentPermissionMode; repository: string; refusal?: string }>;
}>;

/** What the browser reads for an agent this process never spawned, such as a herdr CLI launch. */
export type ReportedLaunch = Readonly<{
  harness: string;
  model: string;
  effort: AgentEffortLevel | typeof UNRECORDED_LAUNCH_VALUE;
  launchSource: "requested" | "observed" | "unknown";
}>;

function launchKey(nodeId: string, paneId: string): string {
  return `${nodeId}\u0000${paneId}`;
}

/**
 * The values are what the spawn asked for, never read back from the pane.
 */
export class LaunchRecordStore {
  readonly #records = new Map<string, AgentLaunchRecord>();
  public readonly lookupDurable: ((nodeId: string, terminalId: string | undefined, agentIdentity: string | null | undefined) => AgentLaunchRecord | undefined) | undefined;

  public constructor(durableLookup?: (nodeId: string, terminalId: string | undefined, agentIdentity: string | null | undefined) => AgentLaunchRecord | undefined) {
    this.lookupDurable = durableLookup;
  }

  public record(nodeId: string, paneId: string, launch: AgentLaunchRecord): void {
    this.#records.set(launchKey(nodeId, paneId), launch);
  }

  public forget(nodeId: string, paneId: string): void {
    this.#records.delete(launchKey(nodeId, paneId));
  }

  /** The pane's agent is changing its model: what it runs is read from it from now on. */
  public forgetModel(nodeId: string, paneId: string): void {
    const record = this.#records.get(launchKey(nodeId, paneId));
    if (record === undefined) return;
    const { agentName, harness } = record;
    this.#records.set(launchKey(nodeId, paneId), { agentName, harness });
  }

  /** A machine whose feed died has no roster left, so its records describe nothing. */
  public forgetMachine(nodeId: string): void {
    const prefix = `${nodeId}\u0000`;
    for (const key of [...this.#records.keys()]) {
      if (key.startsWith(prefix)) {
        this.#records.delete(key);
      }
    }
  }

  /**
   * The feed matches durable records by ID and uses pane and name when the durable lookup or Cairn ID is unavailable.
   */
  public lookup(nodeId: string, paneId: string, agentName: string, terminalId?: string,
    agentIdentity?: string | null): AgentLaunchRecord | undefined {
    if (this.lookupDurable !== undefined && agentIdentity != null) return this.lookupDurable(nodeId, terminalId, agentIdentity);
    return this.lookupInMemoryForFeed(nodeId, paneId, agentName);
  }

  private lookupInMemoryForFeed(nodeId: string, paneId: string, agentName: string): AgentLaunchRecord | undefined {
    const record = this.#records.get(launchKey(nodeId, paneId));
    return record?.agentName === agentName ? record : undefined;
  }

  public get size(): number {
    return this.#records.size;
  }
}

export type LaunchRecordLookup = (
  paneId: string,
  agentName: string,
  terminalId?: string,
  agentIdentity?: string | null,
) => AgentLaunchRecord | undefined;

/**
 * An absent record reads "unknown" rather than an omitted field, so the browser can tell
 * "this sidecar holds no record" from "this sidecar is too old to say". The spawn record wins
 * over what the connector read from the pane, because it is what this sidecar asked for.
 */
export function reportedLaunch(
  record: AgentLaunchRecord | undefined,
  snapshotHarness: string | undefined,
  observed?: RawObservedLaunch,
): ReportedLaunch {
  if (record !== undefined) {
    const model = record.model ?? observed?.model;
    const effort = record.effort ?? observed?.effort;
    const hasRequested = record.model !== undefined || record.effort !== undefined;
    const hasObserved = observed?.model !== undefined || observed?.effort !== undefined;
    return {
      harness: record.harness,
      model: model ?? UNRECORDED_LAUNCH_VALUE,
      effort: effort ?? UNRECORDED_LAUNCH_VALUE,
      launchSource: hasRequested ? "requested" : hasObserved ? "observed" : "requested",
    };
  }
  const readBack = observed?.model !== undefined || observed?.effort !== undefined;
  return {
    harness: snapshotHarness ?? UNRECORDED_LAUNCH_VALUE,
    model: observed?.model ?? UNRECORDED_LAUNCH_VALUE,
    effort: observed?.effort ?? UNRECORDED_LAUNCH_VALUE,
    launchSource: readBack ? "observed" : "unknown",
  };
}
