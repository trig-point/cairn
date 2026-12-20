import { StuckRowActions } from "../../features/fleet/index.ts";
import type { AgentRow, MachineFeed } from "../../shared/fleet/model.js";
import { useStuckAgentActions } from "./useStuckAgentActions.ts";

function StuckRailActions({
  row,
  machineFeeds,
}: {
  readonly row: AgentRow;
  readonly machineFeeds: readonly MachineFeed[];
}): React.JSX.Element {
  const machineFeed = machineFeeds.find((candidate) => candidate.machine === row.machine);
  const actions = useStuckAgentActions(row, row.machine, machineFeed);
  return <StuckRowActions {...actions} occurrenceId={row.occurrenceId} />;
}

/** The rail's render slot for a stuck row, doing what the agent page's Kill and Forget do. */
export function stuckRailActions(
  machineFeeds: readonly MachineFeed[],
): (row: AgentRow) => React.ReactNode {
  return (row) => <StuckRailActions row={row} machineFeeds={machineFeeds} />;
}
