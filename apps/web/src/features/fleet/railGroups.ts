import { RAIL_GROUP_NAME_MAX_LENGTH } from "@cairn/contract";
import { CAIRN_AGENT_ID_PATTERN } from "@cairn/contract/fleet";

import type { AgentRow } from "../../shared/fleet/model.ts";

/**
 * The host stores display groups by Cairn agent ID, which stays stable when an agent's session
 * changes. Grouping an orchestrator moves its lanes with it.
 */
export interface RailGroup {
  readonly id: string;
  readonly name: string;
  readonly memberIds: readonly string[];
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

/** The Cairn agent id a row is grouped by, or undefined when it has none and cannot be grouped. */
export function rowMemberId(row: AgentRow): string | undefined {
  if (row.isParentStub === true) {
    const reference = row.identityRef;
    return reference?.kind === "id" && CAIRN_AGENT_ID_PATTERN.test(reference.id) ? reference.id : undefined;
  }
  return row.cairnAgentId;
}

/**
 * The rows each Cairn id names. Live rows answer first; a stub answers only an id no live row
 * holds. Two or more answering rows mean the id places none of them.
 */
export function rowsByMemberId(rows: readonly AgentRow[]): ReadonlyMap<string, readonly AgentRow[]> {
  const liveAnswers = new Map<string, AgentRow[]>();
  const stubAnswers = new Map<string, AgentRow[]>();
  for (const row of rows) {
    const memberId = rowMemberId(row);
    if (memberId !== undefined) {
      const target = row.isParentStub === true ? stubAnswers : liveAnswers;
      target.set(memberId, [...(target.get(memberId) ?? []), row]);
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
  if (!isRecord(value)) {
    return null;
  }
  const { id, name, memberIds, expanded } = value;
  if (typeof id !== "string" || id.length === 0
    || typeof name !== "string" || !isValidRailGroupName(name)
    || typeof expanded !== "boolean"
    || !Array.isArray(memberIds)
    || !memberIds.every((memberId) => typeof memberId === "string" && CAIRN_AGENT_ID_PATTERN.test(memberId))) {
    return null;
  }
  return { id, name, memberIds: memberIds as string[], expanded };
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
    for (const memberId of group.memberIds) {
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
  return { ...group, memberIds: group.memberIds.filter((stored) => stored !== memberId) };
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
      if (target === undefined || !CAIRN_AGENT_ID_PATTERN.test(action.memberId)) {
        return null;
      }
      return groups.map((group) => {
        const remaining = without(group, action.memberId);
        return group === target ? { ...remaining, memberIds: [...remaining.memberIds, action.memberId] } : remaining;
      });
    case "remove":
      return groups.map((group) => without(group, action.memberId));
    case "reorder": {
      if (target === undefined || !target.memberIds.includes(action.memberId)) {
        return null;
      }
      const others = without(target, action.memberId).memberIds;
      const at = action.beforeMemberId === null ? others.length : others.indexOf(action.beforeMemberId);
      return at < 0
        ? null
        : groups.map((group) => group === target
          ? { ...group, memberIds: others.toSpliced(at, 0, action.memberId) }
          : group);
    }
  }
}
