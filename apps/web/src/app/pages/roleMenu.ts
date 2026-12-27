import { createElement, useCallback, useContext, useState, useSyncExternalStore } from "react";

import { PROMPT_SENDER_ROLE_LABELS } from "@cairn/chat-view/sender";
import type { RailRowSubmenu } from "../../features/fleet/index.ts";
import { AgentRolesContext, agentRoleRefs, storedRoleEntry, type AgentRoleEntry, type AgentRoleRef, type AgentRolesView, type StoredAgentRole } from "../../shared/fleet/agent-roles.ts";
import { markedRole } from "../../shared/fleet/roleMarks.ts";
import { RoleSymbol } from "../../shared/ui/RoleMark.tsx";
import type { AgentRow } from "../../shared/fleet/model.ts";

const ROLE_CHOICES: readonly (readonly [string, StoredAgentRole | null])[] = [
  ...(["director", "orchestrator", "lane"] as const).map((role) => [PROMPT_SENDER_ROLE_LABELS[role], role] as const),
  ["Use name", null],
];
const SET_AT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });

function setByLine({ setByDirector, updatedAt }: AgentRoleEntry): string {
  const by = setByDirector === undefined ? "you" : `director ${setByDirector.name ?? ""}`.trim();
  return `Set by ${by}, ${SET_AT.format(new Date(updatedAt))}`;
}

function roleChoiceSymbol(role: StoredAgentRole | null): React.ReactNode {
  const marked = markedRole(role);
  return marked === undefined ? null : createElement(RoleSymbol, { role: marked });
}

const UNAVAILABLE: AgentRolesView = { kind: "unavailable" };
const unavailable = (): AgentRolesView => UNAVAILABLE;

function blockedReason(row: AgentRow, refs: readonly AgentRoleRef[], view: AgentRolesView, saving: boolean): string | undefined {
  if (row.isParentStub === true) return "Not available for this agent";
  if (refs.length === 0) return "Agent is starting";
  if (view.kind === "signed-out") return "Sign in first";
  if (view.kind === "unavailable") return "Roles unavailable";
  if (view.kind === "loading") return "Loading roles";
  return saving ? "Saving role" : undefined;
}

/** The row menu's "Set role" entry, a director's mark for the row, and the message of the last change the host refused. */
export function useRoleMenu(row: AgentRow): Readonly<{ submenu: RailRowSubmenu; setByDirector: string | undefined; notice: string | null; dismiss: () => void }> {
  const client = useContext(AgentRolesContext);
  const subscribe = useCallback((listener: () => void) => client?.subscribe(listener) ?? (() => undefined), [client]);
  const snapshot = client?.view ?? unavailable;
  const view = useSyncExternalStore(subscribe, snapshot, snapshot);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const dismiss = useCallback(() => setNotice(null), []);
  const refs = agentRoleRefs(row);
  const current = view.kind === "ready" ? storedRoleEntry(refs, view.entries) : undefined;
  const blockedBy = blockedReason(row, refs, view, saving);
  const change = async (role: StoredAgentRole | null): Promise<string | null> => {
    if (client === undefined) return null;
    // A clear covers every ref, the Cairn ID last: a refusal midway then keeps the role stored under it.
    const targets = role === null ? [...refs].reverse() : refs.slice(0, 1);
    try {
      for (const ref of targets) await client.change(ref, role);
    } catch (error) {
      return error instanceof Error ? error.message : "Role not saved";
    }
    return null;
  };
  const choose = (role: StoredAgentRole | null): void => {
    setNotice(null);
    setSaving(true);
    void change(role).then((failure) => {
      setNotice(failure);
      setSaving(false);
    });
  };
  return {
    submenu: {
      label: "Set role",
      disabled: blockedBy !== undefined,
      ...(blockedBy === undefined ? {} : { title: blockedBy }),
      ...(current === undefined ? {} : { note: setByLine(current) }),
      items: ROLE_CHOICES.map(([label, role]) => ({
        label,
        symbol: roleChoiceSymbol(role),
        checked: (current?.role ?? null) === role,
        onSelect: () => choose(role),
      })),
    },
    // Marked on the row too, so a role the operator did not choose is seen without opening the menu.
    setByDirector: current?.setByDirector === undefined ? undefined
      : `${PROMPT_SENDER_ROLE_LABELS[current.role]}. ${setByLine(current)}`,
    notice,
    dismiss,
  };
}
