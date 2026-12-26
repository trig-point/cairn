import { railMemberIds } from "@cairn/contract";

import { rowMemberId, rowsByMemberId, type RailGroup, type RailGroupsDocument } from "./railGroups.ts";
import type { AgentGroup, AgentRow } from "./types.ts";

/** A top-level row of the rail: an orchestrator with its lanes, or an agent with no orchestrator. */
export type RailUnit =
  | { readonly kind: "orchestrator"; readonly group: AgentGroup }
  | { readonly kind: "standalone"; readonly row: AgentRow };

export interface PlacedRailGroup {
  readonly group: RailGroup;
  readonly units: readonly RailUnit[];
}

export interface RailPlacement {
  readonly named: readonly PlacedRailGroup[];
  /** The groupAgents output less every placed unit, in its own order. */
  readonly ungrouped: readonly AgentGroup[];
}

export function groupRows(group: AgentGroup): readonly AgentRow[] {
  return [
    ...(group.orchestrator === null ? [] : [group.orchestrator]),
    ...group.lanes,
    ...(group.childGroups ?? []).flatMap(groupRows),
  ];
}

export function unitRows(unit: RailUnit): readonly AgentRow[] {
  return unit.kind === "standalone" ? [unit.row] : groupRows(unit.group);
}

export function unitHead(unit: RailUnit): AgentRow | null {
  return unit.kind === "standalone" ? unit.row : unit.group.orchestrator;
}

function railUnits(agentGroups: readonly AgentGroup[]): readonly RailUnit[] {
  return agentGroups.flatMap((group): RailUnit[] => group.orchestrator === null
    ? group.lanes.map((row) => ({ kind: "standalone", row }))
    : [{ kind: "orchestrator", group }]);
}

interface MemberLocation {
  readonly groupIndex: number;
  readonly position: number;
}

/**
 * Lays the stored groups over the groupAgents output. Every row lands in exactly one place: a unit
 * whose head's member key a group holds goes there, and otherwise stays where groupAgents put it.
 */
export function placeRailGroups(
  agentGroups: readonly AgentGroup[],
  document: RailGroupsDocument | null,
): RailPlacement {
  const storedGroups = document?.groups ?? [];
  if (storedGroups.length === 0) {
    return { named: [], ungrouped: agentGroups };
  }
  const units = railUnits(agentGroups);
  const answers = rowsByMemberId(units.flatMap(unitRows));
  const locations = new Map<string, MemberLocation>();
  storedGroups.forEach((group, groupIndex) => {
    railMemberIds(group).forEach((memberId, position) => locations.set(memberId, { groupIndex, position }));
  });

  const placedUnits = storedGroups.map((): { unit: RailUnit; position: number }[] => []);
  const placed = new Set<RailUnit>();
  for (const unit of units) {
    const head = unitHead(unit);
    const memberId = head === null ? undefined : rowMemberId(head);
    const answering = memberId === undefined ? [] : answers.get(memberId) ?? [];
    const location = memberId === undefined ? undefined : locations.get(memberId);
    if (location !== undefined && answering.length === 1 && answering[0] === head) {
      placedUnits[location.groupIndex]?.push({ unit, position: location.position });
      placed.add(unit);
    }
  }

  return {
    named: storedGroups.map((group, groupIndex) => ({
      group,
      units: (placedUnits[groupIndex] ?? [])
        .sort((left, right) => left.position - right.position)
        .map(({ unit }) => unit),
    })),
    ungrouped: ungroupedAgentGroups(agentGroups, units, placed),
  };
}

function ungroupedAgentGroups(
  agentGroups: readonly AgentGroup[],
  units: readonly RailUnit[],
  placed: ReadonlySet<RailUnit>,
): readonly AgentGroup[] {
  const placedRows = new Set(units.filter((unit) => placed.has(unit)).flatMap(unitRows));
  return agentGroups.flatMap((group): AgentGroup[] => {
    if (group.orchestrator !== null) {
      return placedRows.has(group.orchestrator) ? [] : [group];
    }
    const lanes = group.lanes.filter((lane) => !placedRows.has(lane));
    return lanes.length === 0 ? [] : [{ ...group, lanes }];
  });
}
