import { useState } from "react";

import { waitsOnYou } from "../../../shared/fleet/derive.ts";
import type { RailWidthBand } from "../../../shared/railWidth.ts";
import { unitRows, type PlacedRailGroup, type RailUnit } from "../railGroupsPlacement.ts";
import { GroupBox, GroupLanes } from "./GroupBox.tsx";
import { RailGroupNameField } from "./RailGroupNameField.tsx";
import { RailRowMenu } from "./RailRowMenu.tsx";

function railGroupCounts(units: readonly RailUnit[]): { agents: number; needsYou: number } {
  const rows = units.flatMap(unitRows).filter((row) => row.isParentStub !== true);
  return { agents: rows.length, needsYou: rows.filter(waitsOnYou).length };
}

function countText(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export interface RailNamedGroupProps {
  readonly placed: PlacedRailGroup;
  readonly expanded: boolean;
  readonly writable: boolean;
  readonly band: RailWidthBand;
  readonly onToggle: (expanded: boolean) => void;
  readonly onRename: (name: string) => void;
  readonly onDelete: () => void;
  /** The group's rows, rendered only while it is expanded. */
  readonly renderUnits: () => React.ReactNode;
}

export function RailNamedGroup({
  placed,
  expanded,
  writable,
  band,
  onToggle,
  onRename,
  onDelete,
  renderUnits,
}: RailNamedGroupProps): React.JSX.Element {
  const [renaming, setRenaming] = useState(false);
  const { group } = placed;
  const contentId = `fleet-named-group-${group.id.replace(/[^A-Za-z0-9_-]/gu, "-")}`;
  const counts = railGroupCounts(placed.units);
  const unavailable = writable ? {} : { disabled: true, title: "Not available" };

  const header = renaming ? (
    <RailGroupNameField
      initialName={group.name}
      onCancel={() => setRenaming(false)}
      onSubmit={(name) => {
        setRenaming(false);
        onRename(name);
      }}
    />
  ) : (
    <RailRowMenu
      items={[
        { label: "Rename", onSelect: () => setRenaming(true), ...unavailable },
        { label: "Delete", onSelect: onDelete, ...unavailable },
      ]}
    >
      <button
        className="fleet-rail__row fleet-rail__group-row fleet-rail__named-group-row"
        type="button"
        aria-controls={contentId}
        aria-expanded={expanded}
        data-rail-group-header={group.id}
        onClick={() => onToggle(!expanded)}
      >
        <span className="fleet-rail__row-primary">
          <span aria-hidden="true" className="fleet-rail__group-disclosure">{expanded ? "⌄" : "›"}</span>
          <span className="name fleet-rail__row-name" title={band === "narrow" ? group.name : undefined}>
            {group.name}
          </span>
        </span>
        <span className="fleet-rail__row-meta">
          {expanded ? null : <span className="quieter">{countText(counts.agents, "agent", "agents")}</span>}
          {!expanded && counts.needsYou > 0 ? (
            <span className="fleet-rail__needs-you-badge" data-rail-group-needs-you={counts.needsYou}>
              {countText(counts.needsYou, "needs you", "need you")}
            </span>
          ) : null}
        </span>
      </button>
    </RailRowMenu>
  );

  return (
    <GroupBox className="fleet-rail__group fleet-rail__named-group" label={group.name} data-rail-group={group.id}>
      <div className="fleet-rail__group-header">{header}</div>
      {expanded ? (
        <GroupLanes className="fleet-rail__lane-tree fleet-rail__named-group-tree" id={contentId}>
          {renderUnits()}
        </GroupLanes>
      ) : null}
    </GroupBox>
  );
}
