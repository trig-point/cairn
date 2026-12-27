import type { AgentFeedStatusMessage } from "@cairn/contract";
import { classifyAgentConfig, classifyHarness, type AgentConfigHead, type HarnessReport } from "@cairn/contract/fleet";

/** A machine's last harness report; an undefined report is a connector that predates it. */
export type HarnessReading = Readonly<{ report: HarnessReport | undefined; freshness: "current" | "stale" }>;

export type HarnessStatusField = NonNullable<AgentFeedStatusMessage["harness"]>;

/**
 * Everything drift depends on, read at one moment: the host's control leg, and for every machine on
 * the feed its availability as the browser sees it and its last report.
 */
export type HarnessSnapshot = Readonly<{
  hostNodeId: string;
  hostLegConnected: boolean;
  machines: ReadonlyMap<string, Readonly<{ available: boolean; reading: HarnessReading | undefined }>>;
  agentConfigHead: AgentConfigHead | undefined;
  now: number;
}>;

/** The host's report is the reference only while its leg is up, its feed is available and the report is fresh. */
function referenceOf(snapshot: HarnessSnapshot): HarnessReport | undefined {
  if (!snapshot.hostLegConnected) return undefined;
  const host = snapshot.machines.get(snapshot.hostNodeId);
  return host?.available === true && host.reading?.freshness === "current" ? host.reading.report : undefined;
}

/** Every machine's harness field, as a pure function of the snapshot. */
export function deriveHarnessStatuses(snapshot: HarnessSnapshot): ReadonlyMap<string, HarnessStatusField> {
  const reference = referenceOf(snapshot);
  const statuses = new Map<string, HarnessStatusField>();
  for (const [nodeId, { available, reading }] of snapshot.machines) {
    const report = reading?.report;
    const freshness = available ? reading?.freshness ?? "current" : "stale";
    statuses.set(nodeId, {
      report: report === undefined ? null : structuredClone(report),
      freshness,
      drift: {
        ...classifyHarness(reference, report),
        agentConfig: classifyAgentConfig({ report, fresh: freshness === "current", head: snapshot.agentConfigHead, now: snapshot.now }),
      },
    });
  }
  return statuses;
}
