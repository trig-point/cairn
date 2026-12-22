import type { AgentRole } from "@cairn/contract";

/** A start's role and parent as saved or resolved: null is a proven none, and an omitted field is unknown. */
export type PlacementFields = Readonly<{
  agentRole?: AgentRole | null;
  parentName?: string | null;
  parentNode?: string | null;
  parentAgentId?: string | null;
}>;

/** Why nothing usable was saved for a resumed conversation. */
type SavedPlacementGap ="no identity store" | "store unreadable" | "unrecorded" | "ambiguous record" | "no settings";

/** What the identity store holds for this start; "new" is a start that resumes no conversation. */
export type SavedPlacement =
  | Readonly<{ kind: "new" }>
  | Readonly<{ kind: "saved"; fields: PlacementFields }>
  | Readonly<{ kind: "unknown"; reason: SavedPlacementGap }>;

/** The agent.start fields: a value, null for none, and absent for unknown; a missing parent name is unknown. */
export type WirePlacement = Readonly<{
  agentRole?: AgentRole | null | undefined;
  parentName?: string | undefined;
  parentNode?: string | undefined;
  parentAgentId?: string | null | undefined;
}>;

/** One decision for the launch environment, the dispatch roster and the saved launch settings. */
export type ResumePlacement = PlacementFields & Readonly<{ roster: "set" | "clear" | "keep" }>;

/**
 * CAI-6301: the only place that decides what a missing role or parent means. A wire value wins; an absent one
 * falls back to what was saved, and an absent parent ID is kept only for the same parent name on the same node.
 */
export function resolveResumePlacement(name: string, wire: WirePlacement, saved: SavedPlacement):
  Readonly<{ placement: ResumePlacement; diagnostics: readonly string[] }> {
  const fields = saved.kind === "saved" ? saved.fields : {};
  const gap = saved.kind === "unknown" ? saved.reason : "not saved";
  const report = saved.kind !== "new";
  const diagnostics: string[] = [];
  const agentRole = wire.agentRole !== undefined ? wire.agentRole : fields.agentRole;
  if (agentRole === undefined && report) diagnostics.push(`Saved role unavailable for ${name} (${gap}). Using the role its name implies.`);
  const parent = saved.kind === "new" ? newParent(wire) : resolveParent(name, wire, fields, report ? gap : undefined);
  if (parent.diagnostic !== undefined) diagnostics.push(parent.diagnostic);
  return { placement: { ...(agentRole === undefined ? {} : { agentRole }), ...parent.placement }, diagnostics };
}

function resolveParent(name: string, wire: WirePlacement, saved: PlacementFields, gap: string | undefined):
  Readonly<{ placement: Omit<ResumePlacement, "agentRole">; diagnostic?: string }> {
  if (wire.parentName === undefined) {
    if (wire.parentAgentId === null) return { placement: { parentName: null, parentNode: null, parentAgentId: null, roster: "clear" } };
    if (wire.parentAgentId !== undefined) return { placement: { parentAgentId: wire.parentAgentId, roster: "keep" } };
    const kept = savedParent(saved);
    const nothingSaved = Object.keys(kept).length === 0;
    return { placement: { ...kept, roster: "keep" },
      ...(nothingSaved && gap !== undefined ? { diagnostic: `Parent of ${name} unknown (${gap}); its roster entry is kept.` } : {}) };
  }
  const parentNode = wire.parentNode ?? null;
  const named = { parentName: wire.parentName, parentNode, roster: "set" } as const;
  if (wire.parentAgentId !== undefined) return { placement: { ...named, parentAgentId: wire.parentAgentId } };
  const label = parentNode === null ? wire.parentName : `${wire.parentName} on ${parentNode}`;
  if (saved.parentName === undefined || saved.parentNode === undefined) {
    return { placement: named, ...(gap === undefined ? {} : { diagnostic: `Saved parent unavailable for ${name} (${gap}); ${label} has no known Cairn ID.` }) };
  }
  if (saved.parentName !== wire.parentName || saved.parentNode !== parentNode) {
    return { placement: named, ...(gap === undefined ? {} : { diagnostic: `Parent of ${name} changed to ${label}; its Cairn ID is unknown.` }) };
  }
  return { placement: { ...named, ...(saved.parentAgentId === undefined ? {} : { parentAgentId: saved.parentAgentId }) } };
}

// A new conversation has no roster entry of its own, so an entry under its name belongs to an older agent.
function newParent(wire: WirePlacement): Readonly<{ placement: Omit<ResumePlacement, "agentRole">; diagnostic?: string }> {
  if (wire.parentName !== undefined) return resolveParent("", wire, {}, undefined);
  if (wire.parentAgentId === null) return { placement: { parentName: null, parentNode: null, parentAgentId: null, roster: "clear" } };
  return { placement: { ...(wire.parentAgentId === undefined ? {} : { parentAgentId: wire.parentAgentId }), roster: "clear" } };
}

function savedParent(saved: PlacementFields): PlacementFields {
  return {
    ...(saved.parentName === undefined ? {} : { parentName: saved.parentName }),
    ...(saved.parentNode === undefined ? {} : { parentNode: saved.parentNode }),
    ...(saved.parentAgentId === undefined ? {} : { parentAgentId: saved.parentAgentId }),
  };
}

/** The fields a launch record keeps, leaving unknown ones out. */
export function placementFields(placement: PlacementFields): PlacementFields {
  return { ...(placement.agentRole === undefined ? {} : { agentRole: placement.agentRole }), ...savedParent(placement) };
}
