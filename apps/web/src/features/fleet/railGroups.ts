import {
  fleetRailGroupsSnapshotSchema, railMemberIds, railMemberName, railNameKey, RAIL_GROUP_NAME_MAX_LENGTH,
  validRailMemberOrder, withRailMemberIds, type RailGroupMembers,
} from "@cairn/contract";
import { CAIRN_AGENT_ID_PATTERN } from "@cairn/contract/fleet";

import type { AgentRow } from "../../shared/fleet/model.ts";

/** Grouping an orchestrator moves its lanes with it. */
export interface RailGroup extends RailGroupMembers {
  readonly id: string;
  readonly name: string;
  readonly expanded: boolean;
}

export interface RailGroupsDocument {
  readonly version: 2;
  readonly revision: number;
  readonly groups: readonly RailGroup[];
}

export { RAIL_GROUP_NAME_MAX_LENGTH };

export type RailGroupsAction =
  | { readonly kind: "create"; readonly groupId: string; readonly name: string }
  | { readonly kind: "rename"; readonly groupId: string; readonly name: string }
  | { readonly kind: "delete"; readonly groupId: string }
  | { readonly kind: "set-expanded"; readonly groupId: string; readonly expanded: boolean }
  /** A transfer: the agent leaves every group, then joins this one. */
  | { readonly kind: "move"; readonly groupId: string; readonly memberId: string }
  | { readonly kind: "remove"; readonly memberId: string }
  /** Said by neighbour, not by position: a group also holds members the page does not show. Null is the end. */
  | { readonly kind: "reorder"; readonly groupId: string; readonly memberId: string; readonly beforeMemberId: string | null };

function rowNameKey(row: AgentRow): string | undefined {
  return row.liveness !== "pending" && row.agentName?.trim()
    ? railNameKey(row.machine, row.agentName) : undefined;
}

/** The key a top-level row can be grouped by. */
export function rowMemberId(row: AgentRow): string | undefined {
  if (row.isParentStub === true) {
    const reference = row.identityRef;
    return reference?.kind === "id" && CAIRN_AGENT_ID_PATTERN.test(reference.id) ? reference.id : undefined;
  }
  return row.cairnAgentId ?? (row.parentId === null && row.parentRef === undefined ? rowNameKey(row) : undefined);
}

/**
 * The rows each member key names. Live rows answer first; a stub answers only an id no live row
 * holds. Two or more answering rows mean the key places none of them.
 */
export function rowsByMemberId(rows: readonly AgentRow[]): ReadonlyMap<string, readonly AgentRow[]> {
  const liveAnswers = new Map<string, AgentRow[]>();
  const stubAnswers = new Map<string, AgentRow[]>();
  for (const row of rows) {
    const memberId = rowMemberId(row);
    const target = row.isParentStub === true ? stubAnswers : liveAnswers;
    const name = row.isParentStub === true ? undefined : rowNameKey(row);
    for (const key of new Set([memberId, name])) {
      if (key !== undefined) target.set(key, [...(target.get(key) ?? []), row]);
    }
  }
  const answers = new Map<string, readonly AgentRow[]>(liveAnswers);
  for (const [memberId, stubs] of stubAnswers) {
    if (!answers.has(memberId)) {
      answers.set(memberId, stubs);
    }
  }
  return answers;
}

function isValidRailGroupName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && trimmed.length <= RAIL_GROUP_NAME_MAX_LENGTH && trimmed === name;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseGroup(value: unknown): RailGroup | null {
  const group = fleetRailGroupsSnapshotSchema.shape.groups.element.safeParse(value);
  return group.success && isValidRailGroupName(group.data.name) && validRailMemberOrder(group.data) ? group.data : null;
}

/** The stored value as a current document, or null when it fails any rule. */
export function railGroupsDocumentFrom(parsed: unknown): RailGroupsDocument | null {
  if (!isRecord(parsed) || parsed.version !== 2 || !Array.isArray(parsed.groups)
    || typeof parsed.revision !== "number" || !Number.isSafeInteger(parsed.revision) || parsed.revision < 0) {
    return null;
  }
  const groups: RailGroup[] = [];
  const groupIds = new Set<string>();
  const memberIds = new Set<string>();
  for (const candidate of parsed.groups) {
    const group = parseGroup(candidate);
    if (group === null || groupIds.has(group.id)) {
      return null;
    }
    groupIds.add(group.id);
    for (const memberId of railMemberIds(group)) {
      if (memberIds.has(memberId)) {
        return null;
      }
      memberIds.add(memberId);
    }
    groups.push(group);
  }
  return { version: 2, revision: parsed.revision, groups };
}

export function serializeRailGroupsDocument(document: RailGroupsDocument): string {
  return JSON.stringify(document);
}

function without(group: RailGroup, memberId: string): RailGroup {
  return withRailMemberIds(group, railMemberIds(group).filter((stored) => stored !== memberId));
}

/** The action applied to a document's groups, or null when it no longer fits (its group is gone). */
export function applyRailGroupsAction(
  groups: readonly RailGroup[],
  action: RailGroupsAction,
): readonly RailGroup[] | null {
  const target = "groupId" in action ? groups.find((group) => group.id === action.groupId) : undefined;
  switch (action.kind) {
    case "create":
      if (target !== undefined || !isValidRailGroupName(action.name)) {
        return null;
      }
      return [...groups, { id: action.groupId, name: action.name, memberIds: [], expanded: true }];
    case "rename":
      if (target === undefined || !isValidRailGroupName(action.name)) {
        return null;
      }
      return groups.map((group) => group === target ? { ...group, name: action.name } : group);
    case "delete":
      return target === undefined ? null : groups.filter((group) => group !== target);
    case "set-expanded":
      return target === undefined
        ? null
        : groups.map((group) => group === target ? { ...group, expanded: action.expanded } : group);
    case "move":
      if (target === undefined || (!CAIRN_AGENT_ID_PATTERN.test(action.memberId) && railMemberName(action.memberId) === undefined)) {
        return null;
      }
      return groups.map((group) => {
        const remaining = without(group, action.memberId);
        return group === target ? withRailMemberIds(remaining, [...railMemberIds(remaining), action.memberId]) : remaining;
      });
    case "remove":
      return groups.map((group) => without(group, action.memberId));
    case "reorder": {
      if (target === undefined || !railMemberIds(target).includes(action.memberId)) {
        return null;
      }
      const others = railMemberIds(target).filter((memberId) => memberId !== action.memberId);
      const at = action.beforeMemberId === null ? others.length : others.indexOf(action.beforeMemberId);
      return at < 0
        ? null
        : groups.map((group) => group === target
          ? withRailMemberIds(group, others.toSpliced(at, 0, action.memberId))
          : group);
    }
  }
}
