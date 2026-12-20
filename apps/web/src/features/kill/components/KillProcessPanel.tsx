import type { KillProcessLine, KillReportView } from "../report.ts";

export interface KillProcessPanelProps {
  readonly view: KillReportView;
}

function ProcessList({ label, processes }: { label: string; processes: readonly KillProcessLine[] }): React.JSX.Element | null {
  if (processes.length === 0) {
    return null;
  }
  return (
    <div className="grid gap-1">
      <p className="m-0 text-step--1 text-ink-2">{label}</p>
      <ul className="m-0 grid list-none gap-1 p-0">
        {processes.map((process) => (
          <li key={process.pid} className="flex flex-wrap items-baseline gap-2 text-step--1">
            <span className="font-mono text-ink">{process.basename}</span>
            <span className="font-mono text-ink-3">pid {process.pid}</span>
            <span className="text-ink-2">{process.relation}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The kill's process report: the pane line, the verdict, and every survivor it names. */
export function KillProcessPanel({ view }: KillProcessPanelProps): React.JSX.Element {
  if (view.kind === "pending") {
    return (
      <section aria-label="Kill process report" className="border border-border bg-surface p-3">
        <p className="m-0 text-step--1 text-ink-2" role="status" aria-live="polite">
          Reading the machine's process table for this kill.
        </p>
      </section>
    );
  }
  if (view.kind === "unavailable") {
    return (
      <section aria-label="Kill process report" className="border border-border bg-surface p-3">
        <p className="m-0 text-step--1 text-caution" role="status" aria-live="polite">
          {view.sentence}
        </p>
      </section>
    );
  }
  return (
    <section aria-label="Kill process report" className="grid gap-2 border border-border bg-surface p-3">
      <p className="m-0 text-step-1 text-ink" role="status" aria-live="polite">
        {view.fullyRemoved ? "Fully removed: " : ""}
        {view.verdictLine}
      </p>
      <p className="m-0 text-step--1 text-ink-2">Pane: {view.paneLine}</p>
      <p className="m-0 text-step--1 text-ink-2">{view.agentLine}</p>
      {view.partialLine === null ? null : (
        <p className="m-0 text-step--1 text-caution">{view.partialLine}</p>
      )}
      <ProcessList label="Still running" processes={view.survivors} />
      <ProcessList label="Exited, not yet reaped by its parent" processes={view.zombies} />
      {view.gaps.length === 0 ? null : (
        <div className="grid gap-1">
          <p className="m-0 text-step--1 text-ink-3">This check cannot see:</p>
          <ul className="m-0 grid gap-1 pl-5 text-step--1 text-ink-3">
            {view.gaps.map((gap) => <li key={gap}>{gap}</li>)}
          </ul>
        </div>
      )}
      {view.sampledAt === null ? null : (
        <p className="m-0 text-step--1 text-ink-3">
          Captured {view.sampledAt}{view.revision > 1 ? "; updated after the departure was confirmed" : ""}
        </p>
      )}
    </section>
  );
}
