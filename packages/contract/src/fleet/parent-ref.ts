import { isGroupLeader, type AgentRole } from "../agent-role.ts";

/**
 * How one agent names its parent once the fleet spans two machines.
 *
 * Legacy references use machine-qualified names; operator assignments use a proven Cairn ID or
 * provider session so a Herdr rename cannot move the link to a namesake.
 */
export type FleetParentRef =
  | Readonly<{ kind: "name"; node: string; name: string }>
  | Readonly<{ kind: "id" | "cairn" | "session"; node: string; id: string }>;

/**
 * The same reference on the wire. One payload field rather than the union's two keeps the
 * conversion total, so a malformed kind-and-payload pairing cannot reach a consumer.
 */
export type FleetParentRefWire = Readonly<{
  kind: "name" | "id" | "cairn" | "session";
  node: string;
  value: string;
}>;

/** What a resolver candidate must carry. The sidecar and the browser each hold more. */
export type FleetResolvableAgent = Readonly<{
  nodeId: string;
  agentId: string;
  name: string;
  agentKind?: string | undefined;
  sessionId?: string | null | undefined;
  cairnAgentId?: string | null | undefined;
  cairnAgentIdStatus?: string | undefined;
}>;

export type AgentParentLink = Readonly<{ ref: FleetParentRefWire & Readonly<{ kind: "cairn" | "session" }>; label: string }>;

export function stableAgentRef(agent: Omit<FleetResolvableAgent, "agentId" | "name">): AgentParentLink["ref"] | undefined {
  if (agent.cairnAgentIdStatus === "bound" && agent.cairnAgentId) {
    return { kind: "cairn", node: agent.nodeId, value: agent.cairnAgentId };
  }
  return agent.agentKind && agent.sessionId
    ? { kind: "session", node: agent.nodeId, value: JSON.stringify([agent.agentKind, agent.sessionId]) }
    : undefined;
}

export function fleetParentRefToWire(reference: FleetParentRef): FleetParentRefWire {
  return reference.kind === "name"
    ? { kind: "name", node: reference.node, value: reference.name }
    : { kind: reference.kind, node: reference.node, value: reference.id };
}

export function fleetParentRefFromWire(wire: FleetParentRefWire): FleetParentRef {
  return wire.kind === "name"
    ? { kind: "name", node: wire.node, name: wire.value }
    : { kind: wire.kind, node: wire.node, id: wire.value };
}

/**
 * The group key both the sidecar and the browser spell the same way. The kind is spelled out
 * because an agent may legitimately be named `id:x` while an unresolved id `x` is also referenced.
 * Keys are stored (expanded groups), so a well-formed reference must keep the exact key it has.
 */
export function fleetParentRefKey(reference: FleetParentRef): string {
  const wire = fleetParentRefToWire(reference);
  return `${encodeKeyPart(wire.node)}::${wire.kind}:${encodeKeyPart(wire.value)}`;
}

/**
 * encodeURIComponent, made total. It throws on a lone surrogate (CAI-2752), so each one becomes
 * `%uXXXX`: encodeURIComponent never writes `%u` (a literal `%` becomes `%25`), so keys stay distinct.
 */
function encodeKeyPart(text: string): string {
  let encoded = "";
  for (const codePoint of text) {
    const unit = codePoint.charCodeAt(0);
    encoded += codePoint.length === 1 && unit >= 0xd800 && unit <= 0xdfff
      ? `%u${unit.toString(16).toUpperCase()}`
      : encodeURIComponent(codePoint);
  }
  return encoded;
}

/**
 * The one live lookup in the estate. It is pure, so a parent that appears later, restarts with a
 * new terminal id, or gains a namesake on the other machine needs no recompute machinery.
 */
export function resolveFleetParentRef<TAgent extends FleetResolvableAgent>(
  agents: readonly TAgent[],
  reference: FleetParentRef,
): TAgent | undefined {
  if (reference.kind === "id") {
    return undefined;
  }
  const matches = agents.filter(
    (candidate) => candidate.nodeId === reference.node && (reference.kind === "name"
      ? candidate.name === reference.name
      : reference.kind === "cairn"
        ? candidate.cairnAgentIdStatus === "bound" && candidate.cairnAgentId === reference.id
        : candidate.agentKind !== undefined && candidate.sessionId != null
          && JSON.stringify([candidate.agentKind, candidate.sessionId]) === reference.id),
  );
  // A duplicated identity cannot prove which parent was selected.
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * The shared wording for why a chosen parent cannot hold a child, keeping the picker's disabled
 * row and the sidecar's refusal in step (CAI-1877).
 */
export const UNLINKABLE_PARENT_REASON = "not an orchestrator and sits under none";

/** What a grouping walk needs beyond identity: its role and the link it follows. */
export type FleetGroupableAgent = FleetResolvableAgent & Readonly<{
  role?: AgentRole;
  parentRef?: FleetParentRef;
}>;

/**
 * Where a walk up the parent chain ended. An orchestrator or director can lead the group.
 */
export type FleetGroupingWalk<TAgent> =
  | Readonly<{ kind: "orchestrator"; orchestrator: TAgent }>
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "cycle"; selectedName: string }>
  | Readonly<{ kind: "broken"; selectedName: string; brokenAt: FleetParentRef }>
  | Readonly<{ kind: "no-orchestrator"; selectedName: string }>;

/**
 * Resolves the selected agent's group leader. A proposed child also checks the remaining ancestry
 * for cycles and unresolved links above the first group leader.
 */
export function walkFleetGroupingParent<TAgent extends FleetGroupableAgent>(
  agents: readonly TAgent[],
  parentNodeId: string,
  parentAgentId: string,
  child?: Pick<FleetResolvableAgent, "nodeId" | "agentId">,
): FleetGroupingWalk<TAgent> {
  const selected = agents.find(
    (candidate) => candidate.nodeId === parentNodeId && candidate.agentId === parentAgentId,
  );
  if (selected === undefined) {
    return { kind: "absent" };
  }
  const selectedName = selected.name;
  const visited = new Set<string>();
  if (child !== undefined) visited.add(`${child.nodeId}\u0000${child.agentId}`);
  let orchestrator: TAgent | undefined;
  let current: TAgent = selected;
  while (true) {
    const visitKey = `${current.nodeId}\u0000${current.agentId}`;
    if (visited.has(visitKey)) {
      return { kind: "cycle", selectedName };
    }
    visited.add(visitKey);
    if (isGroupLeader(current.role)) {
      orchestrator ??= current;
      if (child === undefined) return { kind: "orchestrator", orchestrator };
    }
    const parentRef = current.parentRef;
    if (parentRef === undefined) {
      return orchestrator === undefined ? { kind: "no-orchestrator", selectedName } : { kind: "orchestrator", orchestrator };
    }
    const next = resolveFleetParentRef(agents, parentRef);
    if (next === undefined) {
      return { kind: "broken", selectedName, brokenAt: parentRef };
    }
    current = next;
  }
}
