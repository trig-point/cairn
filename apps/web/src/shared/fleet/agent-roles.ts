import { stableAgentRef, type AgentRolesSnapshotMessage } from "@cairn/contract";
import { createContext } from "react";

import { realAgentName, type AgentRow } from "./model.ts";

export type AgentRoleEntry = AgentRolesSnapshotMessage["entries"][number];
export type AgentRoleRef = AgentRoleEntry["ref"];
export type StoredAgentRole = AgentRoleEntry["role"];

export type AgentRolesView =
  | Readonly<{ kind: "loading" | "unavailable" | "signed-out" }>
  | Readonly<{ kind: "ready"; entries: readonly AgentRoleEntry[] }>;

export interface AgentRolesClient {
  readonly subscribe: (listener: () => void) => () => void;
  readonly view: () => AgentRolesView;
  /** A null role clears the stored one. A refusal rejects with the sidecar's message. */
  readonly change: (ref: AgentRoleRef, role: StoredAgentRole | null) => Promise<void>;
}

export const AgentRolesContext = createContext<AgentRolesClient | undefined>(undefined);

/** The refs a role may be stored under, in the order the sidecar reads them. */
export function agentRoleRefs(row: AgentRow): readonly AgentRoleRef[] {
  const agent = { nodeId: row.machine, agentKind: row.agentKind, sessionId: row.sessionId };
  const stable = stableAgentRef({ ...row, nodeId: row.machine });
  // An agent that gained a Cairn ID may still hold a role under its session.
  const session = stable?.kind === "cairn" ? stableAgentRef(agent) : undefined;
  return [stable, session].filter((ref) => ref !== undefined);
}

const sameRef = (left: AgentRoleRef, right: AgentRoleRef): boolean =>
  left.kind === right.kind && left.node === right.node && left.value === right.value;

export function storedRoleEntry(refs: readonly AgentRoleRef[], entries: readonly AgentRoleEntry[]): AgentRoleEntry | undefined {
  for (const ref of refs) {
    const found = entries.find(({ ref: held }) => sameRef(held, ref));
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Who set the role. A director goes by its name of now, read from the one live row that holds its ref. */
export function roleSetter({ setByDirector }: Pick<AgentRoleEntry, "setByDirector">, agents: readonly AgentRow[]): string {
  if (setByDirector === undefined) return "you";
  const [director, ...others] = agents.filter((agent) => agent.isParentStub !== true && agentRoleRefs(agent).some((ref) => sameRef(ref, setByDirector.ref)));
  if (director === undefined || others.length > 0) return "the director";
  // A name Cairn restored is in the list, but the agent itself publishes a placeholder.
  const name = director.publishedName === undefined ? realAgentName(director) : director.name;
  return name === undefined ? "the director" : `director ${name}`;
}

// Both roles must be known: a wrong note is worse than none.
export function roleAwaitsRestart({ role, startedRole, feed, away }: Pick<AgentRow, "role" | "startedRole" | "feed" | "away">): boolean {
  return feed === "live" && away !== true && role !== undefined && startedRole !== undefined && role !== startedRole;
}

// A resume takes the set role for these kinds.
export function roleRestartHint({ agentKind }: Pick<AgentRow, "agentKind">): string | undefined {
  return agentKind === "claude" || agentKind === "codex" || agentKind === "gemini" ? "End the agent and resume its conversation" : undefined;
}
