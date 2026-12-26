import { CAIRN_AGENT_ID_PATTERN } from "./fleet/agent-id.ts";

type MemberName = { nodeId: string; name: string };
type PositionedName = MemberName & { index: number };

export interface RailGroupMembers {
  readonly memberIds: readonly string[];
  /** Positions in the full order, kept separately for older readers. */
  readonly memberNames?: readonly PositionedName[] | undefined;
}

export function railNameKey(nodeId: string, name: string): string {
  return `${nodeId.length}:${nodeId}${name}`;
}

export function railMemberName(key: string): MemberName | undefined {
  const separator = key.indexOf(":");
  if (separator < 1) return undefined;
  const nodeLength = Number(key.slice(0, separator));
  if (!Number.isSafeInteger(nodeLength) || nodeLength < 1) return undefined;
  const start = separator + 1;
  const nodeId = key.slice(start, start + nodeLength);
  const name = key.slice(start + nodeLength);
  return name.trim() && key === railNameKey(nodeId, name) ? { nodeId, name } : undefined;
}

export function railMemberIds({ memberIds, memberNames }: RailGroupMembers): readonly string[] {
  if (memberNames === undefined) return memberIds;
  const ordered = [...memberIds];
  for (const { nodeId, name, index } of memberNames) ordered.splice(index, 0, railNameKey(nodeId, name));
  return ordered;
}

export function validRailMemberOrder({ memberIds, memberNames = [] }: RailGroupMembers): boolean {
  return memberNames.every(({ index, name }, offset) => name.trim().length > 0
    && index <= memberIds.length + offset && index > (memberNames[offset - 1]?.index ?? -1));
}

export function withRailMemberIds<Group extends RailGroupMembers>(group: Group, ordered: readonly string[]) {
  const memberIds = ordered.filter(memberId => CAIRN_AGENT_ID_PATTERN.test(memberId));
  const memberNames = ordered.flatMap((memberId, index) => {
    const name = railMemberName(memberId);
    return name === undefined ? [] : [{ ...name, index }];
  });
  const updated: Omit<Group, keyof RailGroupMembers> & { memberIds: string[]; memberNames?: PositionedName[] } =
    { ...group, memberIds, memberNames };
  if (memberNames.length === 0) delete updated.memberNames;
  return updated;
}
