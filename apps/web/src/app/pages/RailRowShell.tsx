import { useCallback, useMemo, useState } from "react";

import { RailRowMenu, restartCosts, SwitchNote, type RailRowMenuItem } from "../../features/fleet/index.ts";
import { RESTART_MENU_LABELS, restartSubjectOf, useAgentRestart, type AgentRestartControl } from "../../features/restart/index.ts";
import { machineOffersRename } from "../../features/rename/index.ts";
import { AgentNameHeading } from "../../features/rename/index.tsx";
import { RenameField } from "../../features/rename/components/RenameField.tsx";
import { ParentPicker } from "../../features/parent/index.tsx";
import { parentAssignmentItem } from "../../features/parent/index.ts";
import { canRestartForRole, restartItem } from "./restartItem.ts";
import { useRoleMenu } from "./roleMenu.ts";
import { roleAwaitsRestart, roleRestartHint } from "../../shared/fleet/agent-roles.ts";
import { realAgentName, type AgentRow, type MachineFeed } from "../../shared/fleet/model.js";
import type { SwitchStartEvent, SwitchStartState } from "../../features/fleet/switchWords.ts";

function rowCanRename(row: AgentRow, machineFeed: MachineFeed | undefined): boolean {
  return row.occurrenceId !== undefined
    && row.isParentStub !== true
    && row.feed === "live"
    && machineOffersRename(machineFeed);
}

type RestartChoice = "bypass" | "default" | "role";

function RestartConfirm({ mode, costs, onConfirm, onCancel }: Readonly<{
  mode: RestartChoice;
  costs: readonly string[];
  onConfirm: () => void;
  onCancel: () => void;
}>): React.JSX.Element {
  return (
    <div
      className="fleet-rail__row fleet-rail__restart-confirm"
      role="group"
      aria-label={mode === "role" ? "Restart to apply" : RESTART_MENU_LABELS[mode]}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          onCancel();
        }
      }}
    >
      <span className="fleet-rail__restart-question">{mode === "role" ? "Restart with the new role?" : `Restart with ${mode} permissions?`}</span>
      {costs.map((cost) => <span key={cost} className="fleet-rail__restart-cost">{cost}</span>)}
      <button type="button" className="fleet-rail__restart-button" onClick={onConfirm}>{mode === "role" ? "Restart" : "Switch"}</button>
      <button type="button" className="fleet-rail__restart-button" onClick={onCancel} autoFocus>Cancel</button>
    </div>
  );
}

function RestartNote({ restart }: Readonly<{ restart: AgentRestartControl }>): React.JSX.Element | null {
  if (restart.notice === null) {
    return null;
  }
  if (restart.busy) {
    return <span className="fleet-rail__restart-note" role="status">{restart.notice}</span>;
  }
  return (
    <button type="button" className="fleet-rail__restart-note" title={restart.detail} onClick={restart.reset}>
      {restart.notice}
    </button>
  );
}

function RoleNote({ row, onRestart }: Readonly<{ row: AgentRow; onRestart: (() => void) | undefined }>): React.JSX.Element | null {
  if (!roleAwaitsRestart(row)) return null;
  return onRestart === undefined
    ? <span className="fleet-rail__restart-note" title={roleRestartHint(row)}>Restart to apply</span>
    : <button type="button" className="fleet-rail__restart-note fleet-rail__restart-note--action" title={roleRestartHint(row)}
      onClick={onRestart}>Restart to apply</button>;
}

function RailRowShell({
  row,
  rowElement,
  machineFeeds,
  agents,
  groupItems,
}: {
  readonly row: AgentRow;
  readonly rowElement: React.JSX.Element;
  readonly machineFeeds: readonly MachineFeed[];
  readonly agents: readonly AgentRow[];
  readonly groupItems: readonly RailRowMenuItem[];
}): React.JSX.Element {
  const [editing, setEditing] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const [restartMode, setRestartMode] = useState<RestartChoice | null>(null);
  const [startState, setStartState] = useState<SwitchStartState>({ kind: "idle" });
  const onStartStateChange = useCallback((event: SwitchStartEvent): void => {
    setStartState((current) => {
      if (event.kind === "starting") return { kind: "starting", switchId: event.switchId };
      return current.kind === "starting" && current.switchId === event.switchId ? { kind: "idle" } : current;
    });
  }, []);
  const stopEditing = useCallback(() => setEditing(false), []);
  const machineFeed = machineFeeds.find((feed) => feed.machine === row.machine);
  const canRename = rowCanRename(row, machineFeed);
  const restartSubject = useMemo(() => restartSubjectOf(row), [row]);
  const restart = useAgentRestart(restartSubject);
  const askRoleRestart = row.role !== undefined && canRestartForRole(row, restart) ? () => setRestartMode("role") : undefined;
  const role = useRoleMenu(row, agents, askRoleRestart);
  // A lease claim raises the machine's fence, which withdraws its write capabilities until the
  // connector acknowledges; an open field must outlast that blink or it loses what was typed.
  if (editing) {
    return (
      <div className="fleet-rail__row fleet-rail__rename-row">
        <RenameField subject={row} currentName={realAgentName(row)} onClose={stopEditing} />
      </div>
    );
  }
  if (restartMode !== null) {
    return (
      <RestartConfirm
        mode={restartMode}
        costs={restartCosts(row)}
        onConfirm={() => {
          setRestartMode(null);
          if (restartMode === "role") restart.submit(restartSubject.bypass ? "bypass" : "default", row.role);
          else restart.submit(restartMode);
        }}
        onCancel={() => setRestartMode(null)}
      />
    );
  }
  const switchItem = restartItem(row, machineFeed, restart, (toBypass) => {
    setRestartMode(toBypass ? "bypass" : "default");
  }, startState);
  return (
    <>
      <RailRowMenu
        items={[{
          label: "Rename",
          onSelect: () => setEditing(true),
          disabled: !canRename,
          ...(canRename ? {} : { title: "Not available for this agent" }),
        }, parentAssignmentItem(row, machineFeed?.actionCapabilities, () => setAssigning(true)), ...groupItems]}
        submenus={[role.submenu, { label: "Permissions", items: [switchItem] }]}
      >
        {rowElement}
      </RailRowMenu>
      <RestartNote restart={restart} />
      <SwitchNote row={row} startState={startState} onStartStateChange={onStartStateChange} />
      <RoleNote row={row} onRestart={askRoleRestart} />
      {role.notice === null ? null : (
        <button type="button" className="fleet-rail__restart-note" onClick={role.dismiss}>{role.notice}</button>
      )}
      {assigning ? <ParentPicker row={row} onClose={() => setAssigning(false)} /> : null}
    </>
  );
}

/** The rail's row wrapper: a right-click menu, and the rename field in the row's place while editing. */
export function railRowShell(
  machineFeeds: readonly MachineFeed[],
  agents: readonly AgentRow[],
): (row: AgentRow, rowElement: React.JSX.Element, groupItems?: readonly RailRowMenuItem[]) => React.ReactNode {
  return (row, rowElement, groupItems) => (
    <RailRowShell key={row.occurrenceId} row={row} rowElement={rowElement} machineFeeds={machineFeeds} agents={agents} groupItems={groupItems ?? []} />
  );
}

/** The agent page's heading with Rename beside it, under the same rule as the rail's menu item. */
export function agentNameHeading(agent: AgentRow, machineFeed: MachineFeed | undefined, held = false): React.JSX.Element {
  return (
    <AgentNameHeading
      subject={agent}
      displayName={agent.name}
      currentName={realAgentName(agent)}
      canRename={rowCanRename(agent, machineFeed)}
      held={held}
    />
  );
}
