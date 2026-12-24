import { Children, useState } from "react";

import { rowMemberId, type RailGroupsAction } from "../railGroups.ts";
import { unitHead, type PlacedRailGroup } from "../railGroupsPlacement.ts";
import type { AgentRow } from "../types.ts";
import type { RailRowMenuItem } from "./RailRowMenu.tsx";

const RAIL_MEMBER_DRAG_TYPE = "application/x-cairn-rail-member";

/** The Cairn ids of a group's rows in the order the page shows them. */
export function shownMemberIds(placed: PlacedRailGroup): readonly string[] {
  return placed.units.flatMap((unit) => {
    const head = unitHead(unit);
    const memberId = head === null ? undefined : rowMemberId(head);
    return memberId === undefined ? [] : [memberId];
  });
}

/** "Move up" and "Move down" for a row in a named group. */
export function railOrderItems({ row, placed, writable, apply }: {
  readonly row: AgentRow;
  readonly placed: PlacedRailGroup;
  readonly writable: boolean;
  readonly apply: (action: RailGroupsAction) => void;
}): readonly RailRowMenuItem[] {
  const shown = shownMemberIds(placed);
  const memberId = rowMemberId(row);
  const at = memberId === undefined ? -1 : shown.indexOf(memberId);
  if (memberId === undefined || at < 0) {
    return [];
  }
  const item = (label: string, possible: boolean, beforeMemberId: string | null): RailRowMenuItem => ({
    label,
    disabled: !writable || !possible,
    ...(writable ? {} : { title: "Not available" }),
    returnsFocus: true,
    onSelect: () => apply({ kind: "reorder", groupId: placed.group.id, memberId, beforeMemberId }),
  });
  return [
    item("Move up", at > 0, shown[at - 1] ?? null),
    item("Move down", at < shown.length - 1, shown[at + 2] ?? null),
  ];
}

interface Drag {
  readonly memberId: string;
  /** The row it would land before, null for the end, or undefined with no landing place. */
  readonly before?: string | null;
}

/** The first unit whose middle is below the pointer, or null for the end. */
function landingBefore(list: Element, pointerY: number): string | null {
  const next = [...list.querySelectorAll(":scope > [data-rail-unit]")].find((unit) => {
    const box = unit.getBoundingClientRect();
    return pointerY < box.top + box.height / 2;
  });
  return next?.getAttribute("data-rail-unit") ?? null;
}

/** Only the unit's own head row starts a drag: not a lane, a field, or anything on a touch screen. */
function startsAtHead(unit: Element, target: EventTarget, pointerType: string): boolean {
  const row = unit.querySelector(".fleet-rail__row");
  // A disabled button passes the pointer to its title wrapper.
  const handle = row?.closest(".fleet-rail__row-tip") ?? row;
  return pointerType !== "touch" && target instanceof Node && handle?.contains(target) === true
    && handle.querySelector("input") === null;
}

/**
 * A named group's top-level units, which the operator drags into order with the browser's own drag
 * and drop. `memberIds` and `children` are in the same order.
 */
export function RailUnitList({ memberIds, enabled, onReorder, children }: {
  readonly memberIds: readonly string[];
  readonly enabled: boolean;
  readonly onReorder: (memberId: string, beforeMemberId: string | null) => void;
  readonly children: React.ReactNode;
}): React.JSX.Element {
  const [drag, setDrag] = useState<Drag | null>(null);
  // A row that leaves the group ends its drag for good, even if it comes back before the release.
  if (drag !== null && (!enabled || !memberIds.includes(drag.memberId))) {
    setDrag(null);
  }
  return (
    <div
      className="fleet-rail__unit-list"
      onDragOver={(event) => {
        if (drag === null) {
          return;
        }
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        const before = landingBefore(event.currentTarget, event.clientY);
        if (before !== drag.before) {
          setDrag({ memberId: drag.memberId, before });
        }
      }}
      onDragLeave={(event) => {
        if (drag !== null && !event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDrag({ memberId: drag.memberId });
        }
      }}
      onDrop={(event) => {
        if (drag === null) {
          return;
        }
        event.preventDefault();
        setDrag(null);
        const before = landingBefore(event.currentTarget, event.clientY);
        const current = memberIds[memberIds.indexOf(drag.memberId) + 1] ?? null;
        if (before !== drag.memberId && before !== current) {
          onReorder(drag.memberId, before);
        }
      }}
    >
      {/* Not Children.map, whose keys follow the child's: a redrawn row must not remount its dragged unit. */}
      {Children.toArray(children).map((child, index) => {
        const memberId = memberIds[index];
        if (memberId === undefined) {
          return child;
        }
        const landing = drag?.before === memberId ? "before"
          : drag?.before === null && index === memberIds.length - 1 ? "after" : undefined;
        return (
          <div
            key={memberId}
            className="fleet-rail__unit"
            data-rail-unit={memberId}
            data-rail-drop={landing}
            onPointerDown={(event) => {
              event.currentTarget.draggable = enabled && startsAtHead(event.currentTarget, event.target, event.pointerType);
            }}
            onDragStart={(event) => {
              // Selected text dragged out of a field inside the unit bubbles here too.
              if (event.target !== event.currentTarget) {
                return;
              }
              event.dataTransfer.setData(RAIL_MEMBER_DRAG_TYPE, memberId);
              event.dataTransfer.effectAllowed = "move";
              setDrag({ memberId });
            }}
            onDragEnd={() => setDrag(null)}
          >
            {child}
          </div>
        );
      })}
    </div>
  );
}
