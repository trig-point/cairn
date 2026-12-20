import type { AgentRow, MachineFeed } from "../../../shared/fleet/model.ts";
import { railGroupsDocument } from "../state/railGroupsStore.ts";
import type { RailGroupsControls } from "../state/useRailGroups.ts";
import { dashboardLines, fleetScopeText } from "./dashboardModel.ts";
import "./FleetPageHeading.css";

export interface FleetPageHeadingProps {
  /** The same rows, feeds and groups the dashboard below it receives, so the count matches its boxes. */
  readonly rows: readonly AgentRow[];
  readonly machineFeeds: readonly MachineFeed[];
  readonly railGroups: RailGroupsControls;
}

/** The inner screen's and the phone's page title, with how many orchestrators and independents the board shows. */
export function FleetPageHeading({ rows, machineFeeds, railGroups }: FleetPageHeadingProps): React.JSX.Element {
  const scope = fleetScopeText(dashboardLines(rows, machineFeeds, railGroupsDocument(railGroups.snapshot)));
  return (
    <div className="fleet-page-heading" data-fleet-heading="">
      <h1 className="fleet-page-heading__title">Fleet overview</h1>
      {scope.length === 0 ? null : <span className="fleet-page-heading__scope" data-fleet-scope="">{scope}</span>}
    </div>
  );
}
