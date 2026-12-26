import { useCallback, useMemo, useState } from "react";

import { RailRowMenu, restartCosts, SavedSwitch, switchLine, type RailRowMenuItem } from "../../features/fleet/index.ts";
import { RESTART_MENU_LABELS, restartSubjectOf, useAgentRestart, type AgentRestartControl } from "../../features/restart/index.ts";
import { machineOffersRename } from "../../features/rename/index.ts";
import { AgentNameHeading } from "../../features/rename/index.tsx";
import { RenameField } from "../../features/rename/components/RenameField.tsx";
import { ParentPicker } from "../../features/parent/index.tsx";
import { parentAssignmentItem } from "../../features/parent/index.ts";
import { useRoleMenu } from "./roleMenu.ts";
import { realAgentName, type AgentRow, type MachineFeed } from "../../shared/fleet/model.js";

function rowCanRename(row: AgentRow, machineFeed: MachineFeed | undefined): boolean {
  return row.occurrenceId !== undefined
    && row.isParentStub !== true
    && row.feed === "live"
    && machineOffersRename(machineFeed);
}

function rowCanRestart(row: AgentRow): boolean {
  return row.occurrenceId !== undefined
    && row.isParentStub !== true
    && row.feed === "live"
    && row.sessionId !== null
    && (row.agentKind === "claude" || row.agentKind === "gemini");
}

function restartItem(
  row: AgentRow,
  machineFeed: MachineFeed | undefined,
  restart: AgentRestartControl,
  choose: (bypass: boolean) => void,
): RailRowMenuItem {
  const toBypass = (row.livePermissionMode ?? row.permissionMode) !== "bypass";
  if (row.geminiRoute === "gateway") {
    return { label: "Fixed on a gateway lane", onSelect: () => undefined, disabled: true };
  }
  const blockedBy = !rowCanRestart(row)
    ? "Not available for this agent"
    : restart.busy
      ? "Restarting"
      : toBypass && machineFeed?.bypass !== "allowed"
        ? "Bypass not allowed on this machine"
        : undefined;
  return {
    label: toBypass ? RESTART_MENU_LABELS.bypass : RESTART_MENU_LABELS.default,
    onSelect: () => choose(toBypass),
    disabled: blockedBy !== undefined,
    ...(blockedBy === undefined ? {} : { title: blockedBy }),
  };
}

function SwitchNote({ row }: Readonly<{ row: AgentRow }>): React.JSX.Element | null {
  const saved = row.agentSwitch;
  if (saved === undefined || switchLine(saved) === undefined) return null;
  return (
    <div className="fleet-rail__switch" role="group" aria-label={`Permission switch of ${row.name}`}>
      <SavedSwitch key={saved.id} nodeId={row.machine} saved={saved} />
    </div>
  );
}

function RestartConfirm({ mode, costs, onConfirm, onCancel }: Readonly<{
  mode: "bypass" | "default";
  costs: readonly string[];
  onConfirm: () => void;
  onCancel: () => void;
}>): React.JSX.Element {
  return (
    <div
      className="fleet-rail__row fleet-rail__restart-confirm"
      role="group"
      aria-label={RESTART_MENU_LABELS[mode]}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          onCancel();
        }
      }}
    >
      <span className="fleet-rail__restart-question">{`Restart with ${mode} permissions?`}</span>
      {costs.map((cost) => <span key={cost} className="fleet-rail__restart-cost">{cost}</span>)}
      <button type="button" className="fleet-rail__restart-button" onClick={onConfirm}>Switch</button>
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

function RailRowShell({
  row,
  rowElement,
  machineFeeds,
  groupItems,
}: {
  readonly row: AgentRow;
  readonly rowElement: React.JSX.Element;
  readonly machineFeeds: readonly MachineFeed[];
  readonly groupItems: readonly RailRowMenuItem[];
}): React.JSX.Element {
  const [editing, setEditing] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const [restartMode, setRestartMode] = useState<"bypass" | "default" | null>(null);
  const stopEditing = useCallback(() => setEditing(false), []);
  const machineFeed = machineFeeds.find((feed) => feed.machine === row.machine);
  const canRename = rowCanRename(row, machineFeed);
  const restartSubject = useMemo(() => restartSubjectOf(row), [row]);
  const restart = useAgentRestart(restartSubject);
  const role = useRoleMenu(row);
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
          restart.submit(restartMode);
        }}
        onCancel={() => setRestartMode(null)}
      />
    );
  }
  const switchItem = restartItem(row, machineFeed, restart, (toBypass) => {
    setRestartMode(toBypass ? "bypass" : "default");
  });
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
      <SwitchNote row={row} />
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
): (row: AgentRow, rowElement: React.JSX.Element, groupItems?: readonly RailRowMenuItem[]) => React.ReactNode {
  return (row, rowElement, groupItems) => (
    <RailRowShell key={row.occurrenceId} row={row} rowElement={rowElement} machineFeeds={machineFeeds} groupItems={groupItems ?? []} />
  );
}

/** The agent page's heading with Rename beside it, under the same rule as the rail's menu item. */
export function agentNameHeading(agent: AgentRow, machineFeed: MachineFeed | undefined): React.JSX.Element {
  return (
    <AgentNameHeading
      subject={agent}
      displayName={agent.name}
      currentName={realAgentName(agent)}
      canRename={rowCanRename(agent, machineFeed)}
    />
  );
}
