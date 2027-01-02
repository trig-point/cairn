import type { AgentRow } from "../../../shared/fleet/model.ts";
import { runsOnRow, showsSwitch, type SwitchStartEvent, type SwitchStartState } from "../switchWords.ts";
import { SavedSwitch } from "./SwitchActions.tsx";
import "./RailRowMenu.css";

/** A row's saved permission switch, beside the row and not in it: a row is itself a button. */
export function SwitchNote({ row, startState, onStartStateChange }: Readonly<{
  row: AgentRow; startState?: SwitchStartState | undefined; onStartStateChange?: (event: SwitchStartEvent) => void;
}>): React.JSX.Element | null {
  const saved = row.agentSwitch;
  if (saved === undefined || !showsSwitch(row)) return null;
  return (
    <div className="fleet-rail__switch" data-switch-note="" role="group" aria-label={saved.launch === undefined ? `Permission switch of ${row.name}` : `Model switch of ${row.name}`}>
      <SavedSwitch key={saved.id} nodeId={row.machine} saved={saved} running={runsOnRow(row)} startState={startState} onStartStateChange={onStartStateChange} />
    </div>
  );
}
