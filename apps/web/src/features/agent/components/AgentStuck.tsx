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
}

/** The age warning shown above a slow agent's terminal. */
export function AgentStuck({
  agent,
  startingSeconds,
  kill,
  onKill,
  forget,
  onForget,
  processPanel = null,
}: AgentStuckProps): React.JSX.Element {
  return (
    <section aria-label="Agent stuck" className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-baseline gap-3 border border-border bg-bg-sunk px-3 py-2">
        <span className="font-mono text-step--1 text-caution" role="status">{startingAgeText(startingSeconds)}</span>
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
      {processPanel === null ? null : (
        // A long report scrolls here, so it cannot push the terminal off a short screen.
        <div className="max-h-[20dvh] overflow-y-auto">{processPanel}</div>
      )}
    </section>
  );
}
