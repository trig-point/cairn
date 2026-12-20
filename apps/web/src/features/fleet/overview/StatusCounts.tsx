import type { AgentRow } from "../../../shared/fleet/model.ts";
import { countNoun } from "../rollup.ts";
import { Badge } from "./Badge.tsx";
import { fleetStatusCounts, type StatusCounts as Counts } from "./overviewModel.ts";
import "../../../shared/components/statusDot.css";
import "./FleetOverview.css";

interface CountSlot {
  readonly key: keyof Counts;
  readonly id: string;
  readonly label: string;
  readonly title: (count: number) => string;
}

const COUNT_SLOTS: readonly CountSlot[] = [
  { key: "needsYou", id: "needs-you", label: "Needs you", title: (count) => `${countNoun(count, "agent")} waiting on you` },
  { key: "working", id: "working", label: "Working", title: (count) => `${countNoun(count, "agent")} working` },
  { key: "idle", id: "idle", label: "Idle", title: (count) => `${countNoun(count, "agent")} idle or starting` },
  { key: "unknown", id: "unknown", label: "Unknown", title: (count) => `${countNoun(count, "agent")} in an unknown state` },
];

/** The app bar's status counts: Needs you, Working, Idle and Unknown. */
export function StatusCounts({ rows }: { readonly rows: readonly AgentRow[] }): React.JSX.Element {
  const counts = fleetStatusCounts(rows);
  return (
    <span aria-label="Agents by status" className="status-counts" data-status-counts="" role="group">
      {COUNT_SLOTS.map((slot) => (
        <Badge key={slot.id} className="status-counts__badge" data-status-count={slot.id} title={slot.title(counts[slot.key])}>
          <span aria-hidden="true" className={`overview-dot overview-dot--${slot.id}`} />
          <span className="status-counts__label">{slot.label}</span>
          <span className="status-counts__value">{counts[slot.key]}</span>
        </Badge>
      ))}
    </span>
  );
}
