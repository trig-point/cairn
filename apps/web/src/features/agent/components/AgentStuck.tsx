import { StuckAgentControls } from "../../../shared/components/StuckAgentControls.tsx";
import { formatQuietAge } from "../../../shared/chromeFormat.js";
import type { AgentRow } from "../../../shared/fleet/model.js";
import type { StartingKillState } from "../surfaceState.ts";

function startingAgeText(startingSeconds: AgentRow["startingSeconds"]): string {
  if (startingSeconds === null || startingSeconds === undefined) {
    return "starting age unavailable";
  }
  return `starting for ${formatQuietAge(startingSeconds)}`;
}

/** What the forget feature renders for this row; structural so this feature imports none of it. */
interface StuckForgetState {
  readonly canForget: boolean;
  readonly busy: boolean;
  readonly notice: string | null;
}

export interface AgentStuckProps {
  agent: AgentRow;
  startingSeconds: AgentRow["startingSeconds"];
  kill: StartingKillState;
  onKill: () => void;
  forget: StuckForgetState;
  onForget: () => void;
  /** The kill's process report, rendered by the page; absent when the kill promised none. */
  processPanel?: React.ReactNode;
  onBackToBoard?: (() => void) | undefined;
}

export function AgentStuck({
  agent,
  startingSeconds,
  kill,
  onKill,
  forget,
  onForget,
  processPanel = null,
  onBackToBoard,
}: AgentStuckProps): React.JSX.Element {
  return (
    <section
      aria-label="Agent stuck"
      className="flex min-h-full min-w-0 items-start justify-center p-4 sm:p-6"
    >
      <div className="grid w-full max-w-5xl gap-4">
        <header className="flex flex-wrap items-baseline gap-3 border-b border-border pb-3">
          <h1 className="m-0 text-step-2 font-semibold text-ink">{agent.name}</h1>
          <span className="text-step--1 text-ink-2">on {agent.machine}</span>
          <span className="font-mono text-step--1 text-caution">{startingAgeText(startingSeconds)}</span>
        </header>
        <p className="m-0 border border-border bg-bg-sunk px-3 py-2 text-step-1 text-caution" role="status">
          No terminal for this agent on {agent.machine}; it may have been closed outside Cairn.
        </p>
        {processPanel}
        <div className="flex flex-wrap items-baseline gap-3 border border-border bg-surface p-3">
          <StuckAgentControls key={agent.occurrenceId} kill={kill} onKill={onKill} forget={forget} onForget={onForget} />
          {kill.notice === null
            ? null
            : (
              <p className="m-0 basis-full text-step--1 text-caution" role="status" aria-live="polite">
                {kill.notice}
              </p>
            )}
          {forget.notice === null
            ? null
            : (
              <p className="m-0 basis-full text-step--1 text-ink-2" role="status" aria-live="polite">
                {forget.notice}
              </p>
            )}
        </div>
        <div>
          <button type="button" onClick={onBackToBoard}>
            back to the board
          </button>
        </div>
      </div>
    </section>
  );
}
