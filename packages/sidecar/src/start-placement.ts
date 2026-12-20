import type { AgentRole } from "@cairn/contract";

/**
 * What a caller learned about the started agent's stored role. Only the kinds named in
 * `startRoleOnWire` as proofs of absence send null; every other kind leaves the field off the wire.
 */
export type RoleEvidence =
  | Readonly<{ kind: "found"; role: AgentRole }>
  | Readonly<{ kind: "new-conversation" }>
  | Readonly<{ kind: "no-role-under-cairn-or-session-ref" }>
  | Readonly<{ kind: "no-role-under-session-ref-only" }>
  | Readonly<{ kind: "store-unreadable" }>
  | Readonly<{ kind: "no-role-identity-store-unreadable" }>;

/** The agent's Cairn ID and the identity store's status for it, as the feed row carries them; empty when unknown. */
export type RoleLookupIdentity = Readonly<{ status?: string | undefined; cairnAgentId?: string | null | undefined }>;

/** What a caller learned about the started agent's grouping parent. */
export type ParentEvidence =
  | Readonly<{ kind: "found"; parentAgentId: string }>
  | Readonly<{ kind: "standalone-requested" }>
  | Readonly<{ kind: "no-parent-on-snapshot" }>
  | Readonly<{ kind: "reparented-without-id" }>
  | Readonly<{ kind: "spawn-parent-without-id" }>
  | Readonly<{ kind: "spawn-parent-id-unproven" }>
  | Readonly<{ kind: "spawn-parent-identity-unreadable" }>
  | Readonly<{ kind: "launch-parent-without-id" }>
  | Readonly<{ kind: "parent-links-unavailable" }>
  | Readonly<{ kind: "dispatch-roster-unreadable" }>
  | Readonly<{ kind: "unrecognized-parent-shape" }>;

/** A value is sent as the value, null only for a proof of absence, and undefined (left off) for anything else. */
export function startRoleOnWire(evidence: RoleEvidence): AgentRole | null | undefined {
  switch (evidence.kind) {
    case "found": return evidence.role;
    case "new-conversation":
    case "no-role-under-cairn-or-session-ref": return null;
    case "no-role-under-session-ref-only":
    case "store-unreadable":
    case "no-role-identity-store-unreadable": return undefined;
  }
  return unreachable(evidence);
}

export function startParentOnWire(evidence: ParentEvidence): string | null | undefined {
  switch (evidence.kind) {
    case "found": return evidence.parentAgentId;
    case "standalone-requested":
    case "no-parent-on-snapshot": return null;
    // The parent may differ from the saved one and its ID is unknown, so an empty ID beats a stale one.
    case "reparented-without-id":
    case "spawn-parent-without-id": return null;
    // The roster name is the launch-time parent, so the saved ID is still right while the name is unresolved.
    case "launch-parent-without-id":
    case "parent-links-unavailable":
    case "unrecognized-parent-shape": return undefined;
    // A store that was not read whole proves nothing about the parent, so the saved ID stays.
    case "spawn-parent-id-unproven":
    case "spawn-parent-identity-unreadable":
    case "dispatch-roster-unreadable": return undefined;
  }
  return unreachable(evidence);
}

function unreachable(evidence: never): never {
  throw new Error(`Unhandled start placement evidence: ${JSON.stringify(evidence)}`);
}
