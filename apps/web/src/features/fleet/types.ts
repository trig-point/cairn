export type {
  AgentReadings,
  AgentRow,
  FeedState,
  MachineFeed,
} from "../../shared/fleet/model.js";

import type {
  AgentRow,
  MachineFeed,
} from "../../shared/fleet/model.js";
import type { AgentSelection } from "../../shared/fleet/selection.ts";
import type { RailRowMenuItem } from "./components/RailRowMenu.tsx";
import type { RailGroupsControls } from "./state/useRailGroups.ts";

export interface AgentGroup {
  id: string;
  orchestrator: AgentRow | null;
  lanes: AgentRow[];
  readonly childGroups?: readonly AgentGroup[];
}

export interface FleetRailProps {
  rows: readonly AgentRow[];
  machineFeeds: readonly MachineFeed[];
  railWidth?: number;
  /** The row the page shows; rows sharing its session but not its launch stay unselected. */
  selection?: AgentSelection | null;
  expandedGroupIds?: readonly string[];
  defaultExpandedGroupIds?: readonly string[];
  onAgentSelect?: (selection: AgentSelection) => void;
  /** Opens a row that has no session yet; without it, such a row stays unclickable. */
  onPreSessionSelect?: (row: AgentRow) => void;
  onGroupToggle?: (groupId: string, isExpanded: boolean) => void;
  /** Kill and Forget for a stuck starting row; without it the row offers none. */
  renderStuckActions?: (row: AgentRow) => React.ReactNode;
  /** Wraps each agent row, for its right-click menu or the field that renames it in place. */
  renderRowShell?: (
    row: AgentRow,
    rowElement: React.JSX.Element,
    /** The named-group items for a top-level row's menu. */
    groupItems?: readonly RailRowMenuItem[],
  ) => React.ReactNode;
  /** The operator's named groups; without it the rail shows none and offers no New group. */
  railGroups?: RailGroupsControls;
  /** Machines with pinned settings; each of their rows carries the pinned marker. */
  pinnedMachines?: ReadonlySet<string>;
  /** Shown under the header: notices that must outlive a row, such as an agent stopped and not relaunched. */
  railNotices?: React.ReactNode;
  /** The row at the rail's top that goes back to the fleet overview. */
  overviewRow?: React.ReactNode;
  /** The operator's plain terminals, listed after the agent groups. */
  terminals?: React.ReactNode;
}
