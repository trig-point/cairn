import { useCallback, useContext, useState, useSyncExternalStore } from "react";

import type { RailRowSubmenu } from "../../features/fleet/index.ts";
import { AgentRolesContext, agentRoleRefs, storedRoleEntry, type AgentRolesView, type StoredAgentRole } from "../../shared/fleet/agent-roles.ts";
import type { AgentRow } from "../../shared/fleet/model.ts";

const ROLE_CHOICES: readonly (readonly [string, StoredAgentRole | null])[] = [
  ["Director", "director"], ["Orchestrator", "orchestrator"], ["Lane", "lane"], ["Use name", null],
];
const UNAVAILABLE: AgentRolesView = { kind: "unavailable" };
const unavailable = (): AgentRolesView => UNAVAILABLE;

/** The row menu's "Set role" entry, and the message of the last change the host refused. */
export function useRoleMenu(row: AgentRow): Readonly<{ submenu: RailRowSubmenu; notice: string | null; dismiss: () => void }> {
  const client = useContext(AgentRolesContext);
  const subscribe = useCallback((listener: () => void) => client?.subscribe(listener) ?? (() => undefined), [client]);
  const snapshot = client?.view ?? unavailable;
  const view = useSyncExternalStore(subscribe, snapshot, snapshot);
  const [notice, setNotice] = useState<string | null>(null);
  const dismiss = useCallback(() => setNotice(null), []);
  const refs = agentRoleRefs(row);
  const current = view.kind === "ready" ? storedRoleEntry(refs, view.entries) : undefined;
  const blockedBy = row.isParentStub === true ? "Not available for this agent"
    : refs.length === 0 ? "Agent is starting"
      : view.kind === "signed-out" ? "Sign in first"
        : view.kind === "unavailable" ? "Roles unavailable"
          : undefined;
  const choose = async (role: StoredAgentRole | null): Promise<string | null> => {
    if (client === undefined || view.kind !== "ready") return null;
    setNotice(null);
    // A clear covers every ref holding a role, or the older one would take over.
    const held = refs.filter((ref) => storedRoleEntry([ref], view.entries) !== undefined);
    const targets = role === null && held.length > 0 ? held : refs.slice(0, 1);
    try {
      for (const ref of targets) await client.change(ref, role);
    } catch (error) {
      return error instanceof Error ? error.message : "Role not saved";
    }
    return null;
  };
  return {
    submenu: {
      label: "Set role",
      disabled: blockedBy !== undefined,
      ...(blockedBy === undefined ? {} : { title: blockedBy }),
      items: ROLE_CHOICES.map(([label, role]) => ({
        label,
        checked: (current?.role ?? null) === role,
        onSelect: () => void choose(role).then(setNotice),
      })),
    },
    notice,
    dismiss,
  };
}
