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

interface Landing {
  readonly groupId: string;
  readonly element: Element;
  readonly before?: string | null;
}

interface Drag {
  readonly memberId: string;
  readonly fromGroup: string | null;
  readonly canMove: boolean;
  readonly element: Element;
  readonly landing: Landing | undefined;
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
  const row = unit.matches(".fleet-rail__row") ? unit : unit.querySelector(".fleet-rail__row");
  // A disabled button passes the pointer to its title wrapper.
  const handle = row?.closest(".fleet-rail__row-tip") ?? row;
  return pointerType !== "touch" && target instanceof Node && handle?.contains(target) === true
    && handle.querySelector("input") === null;
}

/** One browser drag can cross the rail, but only a named group can accept it. */
export function useRailDrag(
  groups: readonly PlacedRailGroup[],
  writable: boolean,
  apply: (action: RailGroupsAction) => void,
) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const landingGroup = drag?.landing?.groupId;
  if (drag !== null && (!writable || (landingGroup !== undefined && !groups.some(({ group }) => group.id === landingGroup)))) {
    setDrag(null);
  }

  function landingAt(event: React.DragEvent): Landing | undefined {
    if (drag === null || !drag.element.isConnected || !(event.target instanceof Element)
      || !event.dataTransfer.types.includes(RAIL_MEMBER_DRAG_TYPE)) {
      return undefined;
    }
    const group = event.target.closest("[data-rail-group]");
    const groupId = group?.getAttribute("data-rail-group");
    if (group === null || groupId === null || groupId === undefined) return undefined;
    if (groupId !== drag.fromGroup) return drag.canMove ? { groupId, element: group } : undefined;
    const list = event.target.closest(".fleet-rail__unit-list");
    return list === null ? undefined : { groupId, element: list, before: landingBefore(list, event.clientY) };
  }

  return {
    landing: drag?.landing,
    start: (memberId: string, fromGroup: string | null, element: Element, canMove: boolean) =>
      setDrag({ memberId, fromGroup, element, canMove, landing: undefined }),
    handlers: {
      onDragEnd: () => setDrag(null),
      onDragEnter: (event: React.DragEvent) => {
        if (landingAt(event) !== undefined) event.preventDefault();
      },
      onDragOver: (event: React.DragEvent) => {
        if (drag === null) return;
        const landing = landingAt(event);
        if (landing !== undefined) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
        }
        if (landing?.groupId !== drag.landing?.groupId || landing?.before !== drag.landing?.before) {
          setDrag({ ...drag, landing });
        }
      },
      onDragLeave: (event: React.DragEvent) => {
        const element = drag?.landing?.element;
        if (drag !== null && element !== undefined
          && !(event.relatedTarget instanceof Node && element.contains(event.relatedTarget))) {
          setDrag({ ...drag, landing: undefined });
        }
      },
      onDrop: (event: React.DragEvent) => {
        const landing = landingAt(event);
        setDrag(null);
        if (drag === null || landing === undefined || event.dataTransfer.getData(RAIL_MEMBER_DRAG_TYPE) !== drag.memberId) return;
        event.preventDefault();
        const { groupId, before } = landing;
        const { memberId } = drag;
        if (before === undefined) {
          apply({ kind: "move", groupId, memberId });
          return;
        }
        const placed = groups.find(({ group }) => group.id === groupId);
        if (placed === undefined) return;
        const members = shownMemberIds(placed);
        const current = members[members.indexOf(memberId) + 1] ?? null;
        if (before !== memberId && before !== current) {
          apply({ kind: "reorder", groupId, memberId, beforeMemberId: before });
        }
      },
    },
  };
}

export function railDragSourceProps(
  memberId: string | undefined,
  groupId: string | null,
  enabled: boolean,
  start: ReturnType<typeof useRailDrag>["start"],
  canMove = enabled,
) {
  return {
    draggable: enabled ? undefined : false,
    onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
      event.currentTarget.draggable = enabled && startsAtHead(event.currentTarget, event.target, event.pointerType);
    },
    onDragStart: (event: React.DragEvent<HTMLElement>) => {
      if (event.target !== event.currentTarget) return;
      if (!enabled || memberId === undefined) {
        event.preventDefault();
        return;
      }
      event.dataTransfer.setData(RAIL_MEMBER_DRAG_TYPE, memberId);
      event.dataTransfer.effectAllowed = "move";
      start(memberId, groupId, event.currentTarget, canMove);
    },
  };
}
/**
 * A named group's top-level units, which the operator drags into order with the browser's own drag
 * and drop. `memberIds` and `children` are in the same order.
 */
export function RailUnitList({ memberIds, enabled, canMove, groupId, destination, start, children }: {
  readonly memberIds: readonly string[];
  readonly enabled: boolean;
  readonly canMove: (index: number) => boolean;
  readonly groupId: string;
  readonly destination: Landing | undefined;
  readonly start: ReturnType<typeof useRailDrag>["start"];
  readonly children: React.ReactNode;
}): React.JSX.Element {
  const before = destination?.groupId === groupId ? destination.before : undefined;
  return (
    <div className="fleet-rail__unit-list">
      {/* Not Children.map, whose keys follow the child's: a redrawn row must not remount its dragged unit. */}
      {Children.toArray(children).map((child, index) => {
        const memberId = memberIds[index];
        if (memberId === undefined) {
          return child;
        }
        const landing = before === memberId ? "before"
          : before === null && index === memberIds.length - 1 ? "after" : undefined;
        return (
          <div
            key={memberId}
            className="fleet-rail__unit"
            data-rail-unit={memberId}
            data-rail-drop={landing}
            {...railDragSourceProps(memberId, groupId, enabled, start, canMove(index))}
          >
            {child}
          </div>
        );
      })}
    </div>
  );
}
