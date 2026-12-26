import { CAIRN_AGENT_ID_PATTERN } from "@cairn/contract/fleet";

import { rowMemberId, type RailGroupsAction, type RailGroupsDocument } from "../railGroups.ts";
import type { AgentRow } from "../types.ts";
import type { RailRowMenuItem } from "./RailRowMenu.tsx";

export interface RailRowGroupMenuInput {
  readonly row: AgentRow;
  /** The stored group the row is placed in, or null at the top level. */
  readonly currentGroupId: string | null;
  readonly document: RailGroupsDocument | null;
  readonly answers: ReadonlyMap<string, readonly AgentRow[]>;
  readonly writable: boolean;
  readonly apply: (action: RailGroupsAction) => void;
}

function disabledItem(label: string, title: string): RailRowMenuItem {
  return { label, onSelect: () => undefined, disabled: true, title };
}

/** Why a row cannot be moved, or null when its member key names it alone. */
export function railGroupMoveReason(row: AgentRow, answers: RailRowGroupMenuInput["answers"], writable: boolean): string | null {
  if (!writable) return "Not available";
  const memberId = rowMemberId(row);
  if (row.isParentStub === true) {
    return "This agent is gone";
  }
  if (memberId === undefined) {
    return "Name this agent first";
  }
  if (answers.get(memberId)?.length === 1) return null;
  return CAIRN_AGENT_ID_PATTERN.test(memberId) ? "Another agent has this id" : "Another agent has this name";
}

/** The group items on a top-level row's menu: one Move per other group, and Remove when grouped. */
export function railRowGroupItems(input: RailRowGroupMenuInput): readonly RailRowMenuItem[] {
  const { row, currentGroupId, document, answers, writable, apply } = input;
  const memberId = rowMemberId(row);
  const otherGroups = (document?.groups ?? []).filter((group) => group.id !== currentGroupId);
  const reason = railGroupMoveReason(row, answers, writable);
  const items: RailRowMenuItem[] = [];
  if (otherGroups.length === 0) {
    if (currentGroupId === null) {
      items.push(disabledItem("Move to group", writable ? "Make a group first" : "Not available"));
    }
  } else if (reason !== null || memberId === undefined) {
    items.push(disabledItem("Move to group", reason ?? "Not available"));
  } else {
    for (const group of otherGroups) {
      items.push({
        id: `move-${group.id}`,
        label: `Move to ${group.name}`,
        onSelect: () => apply({ kind: "move", groupId: group.id, memberId }),
      });
    }
  }
  if (currentGroupId !== null && memberId !== undefined) {
    items.push(writable
      ? { label: "Remove from group", onSelect: () => apply({ kind: "remove", memberId }) }
      : disabledItem("Remove from group", "Not available"));
  }
  return items;
}
