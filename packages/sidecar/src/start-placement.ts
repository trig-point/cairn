import type { AgentRole } from "@cairn/contract";
import { CAIRN_AGENT_ID_PATTERN, type RawAgentSnapshot } from "@cairn/contract/fleet";

export type StartRole = Extract<AgentRole, "lane" | "orchestrator">;

/** What a start knows about one placement field: a value, a proven absence, or nothing. */
export type Placement<TValue> = Readonly<{ kind: "known"; value: TValue }> | Readonly<{ kind: "none" }> | Readonly<{ kind: "unknown" }>;

/** An identity store's answer for one agent, as a feed row carries it; empty when nobody read it. */
export type IdentityRead = Readonly<{ status?: string | undefined; cairnAgentId?: string | null | undefined }>;

/** The role store's answer per ref: undefined when that ref was not read, null when it holds no role. */
export type StoredRoleRead = Readonly<{ cairnRef?: AgentRole | null; sessionRef?: AgentRole | null }> | "unreadable";

/** The feed row fields a relaunch's parent depends on, each written by the store that read it. */
export type RelaunchParentRow = Pick<RawAgentSnapshot, "agent" | "agent_session" | "cairn_agent_id" | "cairn_agent_id_status"
  | "parent_link" | "parent_links_unavailable" | "dispatch_roster_unavailable" | "parent_agent_id" | "parent_name" | "parent_node">;

export type ParentReads =
  | Readonly<{ source: "spawn"; leader: IdentityRead | "standalone" }>
  | Readonly<{ source: "relaunch"; row: RelaunchParentRow; namedRows: readonly IdentityRead[] | "unreadable" }>;

const NONE = { kind: "none" } as const;
const UNKNOWN = { kind: "unknown" } as const;

const known = <TValue,>(value: TValue): Placement<TValue> => ({ kind: "known", value });

export function boundCairnAgentId(identity: IdentityRead): string | undefined {
  return identity.status === "bound" && typeof identity.cairnAgentId === "string" ? identity.cairnAgentId : undefined;
}

function rowIdentity(row: Pick<RawAgentSnapshot, "cairn_agent_id" | "cairn_agent_id_status">): IdentityRead {
  return { status: row.cairn_agent_id_status, cairnAgentId: row.cairn_agent_id };
}

/** None needs a role store read under every ref the agent can have; a missing or failed read is unknown. */
export function rolePlacement(reads: Readonly<{ newConversation: boolean; self: IdentityRead; stored: StoredRoleRead | undefined }>): Placement<AgentRole> {
  const { stored } = reads;
  if (reads.newConversation) return NONE;
  if (stored === undefined || stored === "unreadable") return UNKNOWN;
  const role = stored.cairnRef ?? stored.sessionRef;
  if (role != null) return known(role);
  return stored.cairnRef === null && stored.sessionRef === null && boundCairnAgentId(reads.self) !== undefined ? NONE : UNKNOWN;
}

/** None needs every store behind the parent read whole; any other combination, or a status not listed, is unknown. */
export function parentPlacement(reads: ParentReads): Placement<string> {
  if (reads.source === "spawn") {
    if (reads.leader === "standalone") return NONE;
    // A leader without a bound Cairn ID is still a parent, so its ID is unknown rather than absent.
    const leaderId = boundCairnAgentId(reads.leader);
    return leaderId === undefined ? UNKNOWN : known(leaderId);
  }
  const { row } = reads;
  if (row.parent_links_unavailable === true) return UNKNOWN;
  const link = row.parent_link;
  if (link?.ref.kind === "cairn") return known(link.ref.value);
  // A missed link may hide a later parent, so the roster's launch-time parent counts only after a complete lookup.
  const complete = row.dispatch_roster_unavailable !== true && linksKeyedCompletely(row);
  // A session link names a parent whose Cairn ID is unresolved; only an explicit clear proves there is none.
  if (link !== undefined) return link === null && complete ? NONE : UNKNOWN;
  if (!complete) return UNKNOWN;
  const recorded = row.parent_agent_id;
  // An orphaned lane keeps its parent's Cairn ID here after the parent's row and name are gone.
  if (typeof recorded === "string" && CAIRN_AGENT_ID_PATTERN.test(recorded)) return known(recorded);
  if (row.parent_name != null) return namedParent(reads.namedRows);
  return recorded == null && row.parent_node == null ? NONE : UNKNOWN;
}

// Parent links are stored under the Cairn ref and the session ref, so a lookup without either may miss one.
function linksKeyedCompletely(row: RelaunchParentRow): boolean {
  if (boundCairnAgentId(rowIdentity(row)) !== undefined) return true;
  return row.cairn_agent_id_status === "none" && typeof row.agent === "string" && typeof row.agent_session?.value === "string";
}

// The roster names the launch-time parent, so only one bound row with that name gives its ID.
function namedParent(rows: readonly IdentityRead[] | "unreadable"): Placement<string> {
  const [parent, ...others] = rows === "unreadable" ? [] : rows;
  const parentId = parent === undefined || others.length > 0 ? undefined : boundCairnAgentId(parent);
  return parentId === undefined ? UNKNOWN : known(parentId);
}

/** A start payload field: the value, null for none, and left off when unknown. */
export function placementField<TName extends string, TValue>(name: TName, placement: Placement<TValue>): Partial<Record<TName, TValue | null>> {
  if (placement.kind === "unknown") return {};
  return { [name]: placement.kind === "none" ? null : placement.value } as Partial<Record<TName, TValue | null>>;
}
