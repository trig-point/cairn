import { killReportView, useKillRecord } from "../../features/kill/index.ts";
import { KillProcessPanel } from "../../features/kill/components/KillProcessPanel.tsx";

interface KillProcessReportProps {
  readonly occurrenceId: string | null;
  readonly variant?: "default" | "departure";
}

export function KillProcessReport({
  occurrenceId,
  variant = "default",
}: KillProcessReportProps): React.JSX.Element | null {
  const view = killReportView(useKillRecord(occurrenceId));
  if (view === null) {
    return null;
  }
  if (variant === "departure") {
    if (view.kind !== "arrived" || (view.departureAgentLine === undefined && view.survivors.length === 0)) {
      return null;
    }
    return (
      <div className="grid gap-1">
        {view.departureAgentLine === undefined ? null : (
          <p className="m-0 text-step--1 text-ink-2">{view.departureAgentLine}</p>
        )}
        {view.survivors.map((process) => (
          <p
            key={process.pid}
            data-kill-process-survivor
            className="m-0 text-step--1 text-caution"
          >
            Process {process.pid} ({process.basename}) is still running.
          </p>
        ))}
      </div>
    );
  }
  return <KillProcessPanel view={view} />;
}
