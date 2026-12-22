import { useState } from "react";

import { useTerminalClient, useTerminalView, type Terminal } from "../../../shared/fleet/terminals.ts";
import type { MachineFeed } from "../types.js";

const buttonClass = "button-quiet min-h-11 shrink-0 disabled:opacity-50";

/**
 * Exported for the confirmation test, which loads it through Vite, where Knip cannot see it.
 * @public
 */
export function TerminalRow({ terminal, machineName, confirming, problem, onAsk, onClose, onCancel }: Readonly<{
  terminal: Terminal;
  machineName: string;
  confirming: boolean;
  problem: string | undefined;
  onAsk: () => void;
  onClose: () => void;
  onCancel: () => void;
}>): React.JSX.Element {
  const name = terminal.label === "" ? terminal.folder : terminal.label;
  const opening = terminal.state === "pending";
  return (
    <li className="grid gap-1">
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label={`Close ${name}`}
          onKeyDown={(event) => { if (event.key === "Escape") onCancel(); }}>
          <span className="min-w-0 flex-1 break-words">{`Close ${name}?`}</span>
          <button type="button" className={buttonClass} onClick={onClose}>Close</button>
          <button type="button" className={buttonClass} onClick={onCancel} autoFocus>Cancel</button>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <span className="grid min-w-0 flex-1">
            <span className="truncate text-ink" title={terminal.folder}>{name}</span>
            <span className="truncate text-step--1 text-ink-3">{opening ? `${machineName} · opening` : machineName}</span>
          </span>
          <button type="button" className={buttonClass} disabled={opening} onClick={onAsk} aria-label={`Close ${name}`}>Close</button>
        </div>
      )}
      {problem === undefined ? null : <p className="m-0 text-step--1 text-caution" role="alert">{problem}</p>}
    </li>
  );
}

/** The operator's plain terminals. They are not agents, so they have no agent row, state or page link. */
export function TerminalGroup({ feeds }: Readonly<{ feeds: readonly MachineFeed[] }>): React.JSX.Element | null {
  const client = useTerminalClient();
  const view = useTerminalView();
  const [confirming, setConfirming] = useState<string | null>(null);
  const [problems, setProblems] = useState<Readonly<Record<string, string>>>({});
  const [closed, setClosed] = useState(false);
  if (client === undefined || view === undefined || (view.terminals.length === 0 && view.problem === undefined && !closed)) {
    return null;
  }
  const close = async (id: string): Promise<void> => {
    setConfirming(null);
    setClosed(false);
    setProblems((current) => Object.fromEntries(Object.entries(current).filter(([other]) => other !== id)));
    const problem = await client.close(id);
    if (problem === null) setClosed(true);
    else setProblems((current) => ({ ...current, [id]: problem }));
  };
  return (
    <section className="grid gap-2 py-2" aria-label="Terminals">
      <h2 className="m-0 text-step--1 font-semibold uppercase text-ink-3">Terminals</h2>
      <ul className="m-0 grid list-none gap-2 p-0">
        {view.terminals.map((terminal) => (
          <TerminalRow key={terminal.id} terminal={terminal}
            machineName={feeds.find((feed) => feed.machine === terminal.nodeId)?.machineName ?? terminal.nodeId}
            confirming={confirming === terminal.id} problem={problems[terminal.id]}
            onAsk={() => setConfirming(terminal.id)} onClose={() => void close(terminal.id)}
            onCancel={() => setConfirming(null)} />
        ))}
      </ul>
      {closed ? <p className="m-0 text-step--1 text-ok" role="status">Terminal closed</p> : null}
      {view.problem === undefined ? null : <p className="m-0 text-step--1 text-caution" role="alert">{view.problem}</p>}
    </section>
  );
}
