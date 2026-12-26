import { machineLabel } from "../identityText.js";
import type { DepartedAgent } from "../../../shared/fleet/model.js";
import {
  departureReasonText,
  resolveKillState,
  type KillState,
} from "../surfaceState.js";

export interface AgentDepartedProps {
  departure: DepartedAgent;
  machineNames?: ReadonlyMap<string, string>;
  killState?: KillState;
  /** The kill's captured survivors, rendered inside the departure banner. */
  processPanel?: React.ReactNode;
  onBackToBoard?: (() => void) | undefined;
}

export function AgentDeparted({
  departure,
  machineNames,
  killState = "idle",
  processPanel = null,
  onBackToBoard,
}: AgentDepartedProps): React.JSX.Element {
  const reasonText = departureReasonText(departure.reason);
  const resolvedKillState = resolveKillState(killState, departure);

  return (
    <section
      aria-label="Agent departed"
      className="flex min-h-full min-w-0 items-start justify-center p-4 sm:p-6"
    >
      <div className="grid w-full max-w-5xl gap-4">
        <header className="flex flex-wrap items-baseline gap-3 border-b border-border pb-3">
          <h1 className="m-0 text-step-2 font-semibold text-ink">{departure.name}</h1>
          <span className="text-step--1 text-ink-2">on {machineLabel(departure.machine, machineNames)}</span>
          <span className="font-mono text-step--1 text-caution">{resolvedKillState}</span>
        </header>
        <div className="grid gap-1 border border-border bg-bg-sunk px-3 py-2" role="status">
          <p className="m-0 text-step-1 text-caution">
            This agent left the fleet: {reasonText}.
          </p>
          {processPanel}
        </div>
        <p className="m-0 text-step--1 text-ink-3" data-agent-departed-session>
          Session {departure.sessionId ?? departure.occurrenceId}
        </p>
        <div>
          <button type="button" onClick={onBackToBoard}>
            back to the board
          </button>
        </div>
      </div>
    </section>
  );
}
