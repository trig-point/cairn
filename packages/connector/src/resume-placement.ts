import type { AgentRole } from "@cairn/contract";
import type { RestoredParent } from "./agent-parent-links.ts";

/** A start's saved role: null is a proven none, and an omitted field is unknown. The parent is never saved. */
export type PlacementFields = Readonly<{ agentRole?: AgentRole | null }>;

/** Why nothing usable was saved for a resumed conversation. */
type SavedPlacementGap = "no identity store" | "store unreadable" | "unrecorded" | "ambiguous record" | "no settings";

/** What the identity store holds for this start, and the Cairn ID it recorded; "new" resumes no conversation. */
export type SavedPlacement =
  | Readonly<{ kind: "new" }>
  | Readonly<{ kind: "saved"; fields: PlacementFields; cairnAgentId: string }>
  | Readonly<{ kind: "unknown"; reason: SavedPlacementGap; cairnAgentId?: string }>;

/** The agent.start fields: a value, null for none, and absent for unknown; a missing parent name is unknown. */
export type WirePlacement = Readonly<{
  agentRole?: AgentRole | null | undefined;
  parentName?: string | undefined;
  parentNode?: string | undefined;
  parentAgentId?: string | null | undefined;
}>;

/** One decision for the launch environment, the dispatch roster and the saved launch settings. */
export type ResumePlacement = PlacementFields & Readonly<{
  parentName?: string;
  parentNode?: string;
  /** The exported parent: an ID, or null and omitted both export an empty parent. */
  parentAgentId?: string | null;
  roster: "set" | "clear" | "keep";
}>;

/**
 * CAI-6301: the only place that decides what a missing role or parent means. The role falls back to the saved
 * one. The parent comes from the wire alone, or, for a restore with no sidecar, from its two owners.
 */
export function resolveResumePlacement(name: string, wire: WirePlacement, saved: SavedPlacement, restored?: RestoredParent):
  Readonly<{ placement: ResumePlacement; diagnostics: readonly string[] }> {
  const fields = saved.kind === "saved" ? saved.fields : {};
  const diagnostics: string[] = [];
  const agentRole = wire.agentRole !== undefined ? wire.agentRole : fields.agentRole;
  if (agentRole === undefined && saved.kind !== "new") {
    diagnostics.push(`Saved role unavailable for ${name} (${saved.kind === "unknown" ? saved.reason : "not saved"}). Using the role its name implies.`);
  }
  const parent = restored === undefined ? wireParent(name, wire, saved.kind !== "new") : restoredPlacement(name, restored);
  if (parent.diagnostic !== undefined) diagnostics.push(parent.diagnostic);
  return { placement: { ...(agentRole === undefined ? {} : { agentRole }), ...parent.placement }, diagnostics };
}

type ParentDecision = Readonly<{ placement: Omit<ResumePlacement, "agentRole">; diagnostic?: string }>;

// A new conversation has no roster entry of its own, so it clears rather than keep an older agent's entry.
function wireParent(name: string, wire: WirePlacement, resume: boolean): ParentDecision {
  const unknownId = resume && wire.parentAgentId === undefined
    ? { diagnostic: `Parent ID of ${name} unknown on this start; its environment names no parent.` } : {};
  const id = wire.parentAgentId === undefined ? {} : { parentAgentId: wire.parentAgentId };
  if (wire.parentName !== undefined) {
    return { placement: { parentName: wire.parentName, ...(wire.parentNode === undefined ? {} : { parentNode: wire.parentNode }), ...id,
      roster: "set" }, ...unknownId };
  }
  if (wire.parentAgentId === null) return { placement: { parentAgentId: null, roster: "clear" } };
  return { placement: { ...id, roster: resume ? "keep" : "clear" }, ...unknownId };
}

function restoredPlacement(name: string, restored: RestoredParent): ParentDecision {
  if (restored.kind === "known") return { placement: { parentAgentId: restored.parentAgentId, roster: "keep" } };
  if (restored.kind === "none") return { placement: { parentAgentId: null, roster: "keep" } };
  return { placement: { roster: "keep" }, diagnostic: `Parent of ${name} unknown (${restored.reason}); its environment names no parent.` };
}

/** The fields a launch record keeps, leaving an unknown role out. */
export function placementFields(placement: PlacementFields): PlacementFields {
  return placement.agentRole === undefined ? {} : { agentRole: placement.agentRole };
}

/** The Cairn ID the identity store recorded for this conversation, which a kept roster entry must match. */
export function recordedCairnAgentId(saved: SavedPlacement): string | undefined {
  return saved.kind === "new" ? undefined : saved.cairnAgentId;
}
