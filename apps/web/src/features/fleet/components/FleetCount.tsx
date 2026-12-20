import type { AgentRow, MachineFeed } from "../types.ts";
import { countNoun, fleetHeaderCountText } from "../rollup.ts";

/** The app bar's agent and machine counts; hovering it shows how many agents are active, idle or starting. */
export function FleetCount({ rows, machineFeeds }: { readonly rows: readonly AgentRow[]; readonly machineFeeds: readonly MachineFeed[] }): React.JSX.Element {
  const agentCount = rows.filter((row) => row.isParentStub !== true).length;
  // A machine counts once, however many feeds name it.
  const machineCount = new Set(machineFeeds.map((machineFeed) => machineFeed.machine)).size;
  return (
    <span className="text-step--1 text-ink-3" data-fleet-count="" title={fleetHeaderCountText(rows, machineCount)}>
      {countNoun(agentCount, "agent")} · {countNoun(machineCount, "machine")}
    </span>
  );
}
