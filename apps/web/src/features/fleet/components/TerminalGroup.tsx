import { UPDATE_RUNNING_CLOSE } from "@cairn/contract";
import { Link, useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import { useOptionalFleetSource } from "../../../shared/fleet/source.ts";
import { terminalName, useTerminalClient, useTerminalView, type Terminal, type TerminalClient, type TerminalView } from "../../../shared/fleet/terminals.ts";
import type { MachineFeed } from "../types.js";

const buttonClass = "button-quiet pointer-coarse:min-h-[44px] shrink-0 disabled:opacity-50";

/** Storybook and static renders have no router, so the row degrades to a plain anchor there. */
function TerminalLink({ id, children }: Readonly<{ id: string; children: React.ReactNode }>): React.JSX.Element {
  const router = useRouter({ warn: false }) as unknown;
  const className = "grid min-w-0 flex-1 pointer-coarse:min-h-[44px]";
  return router === null || router === undefined
    ? <a className={className} href={`/terminals/${id}`}>{children}</a>
    : <Link className={className} to="/terminals/$terminalId" params={{ terminalId: id }}>{children}</Link>;
}

function TerminalRow({ terminal, machineName, confirming, problem, disconnected, takeFocus, onAsk, onClose, onStop, onCancel }: Readonly<{
  terminal: Terminal;
  machineName: string;
  confirming: boolean;
  problem: string | undefined;
  disconnected: boolean;
  takeFocus?: boolean;
  onAsk: () => void;
  onClose: () => void;
  onStop: () => void;
  onCancel: () => void;
}>): React.JSX.Element {
  const name = terminalName(terminal);
  const opening = terminal.state === "pending";
  return (
    <li className="grid gap-1">
      {confirming ? (
        <div key="confirm" className="flex flex-wrap items-center gap-2" role="group" aria-label={`Close ${name}`}
          onKeyDown={(event) => { if (event.key === "Escape") onCancel(); }}>
          <span className="min-w-0 flex-1 break-words">{`Close ${name}?`}</span>
          <button type="button" className={buttonClass} onClick={onClose}>Close</button>
          <button type="button" className={buttonClass} onClick={onCancel} autoFocus>Cancel</button>
        </div>
      ) : (
        // Separate keys, so no button is reused and autoFocus runs on both sides.
        <div key="row" className="flex items-center gap-2">
          <TerminalLink id={terminal.id}>
            <span className="truncate text-ink" title={terminal.folder}>{name}</span>
            <span className="truncate text-step--1 text-ink-3">{opening ? `${machineName} · opening` : machineName}</span>
          </TerminalLink>
          <button type="button" className={buttonClass} disabled={opening} autoFocus={takeFocus} onClick={onAsk} aria-label={`Close ${name}`}>Close</button>
        </div>
      )}
      {problem === undefined ? null : <p className="m-0 text-step--1 text-caution" role="alert">{problem}</p>}
      {disconnected ? <p className="m-0 text-step--1 text-caution" role="alert">Not connected</p> : null}
      {problem === UPDATE_RUNNING_CLOSE ? <button type="button" className={`${buttonClass} justify-self-start`} onClick={onStop}>Stop update</button> : null}
    </li>
  );
}

/** The operator's plain terminals. They are not agents, so they have no agent row, state or agent page. */
export function TerminalGroup({ feeds }: Readonly<{ feeds: readonly MachineFeed[] }>): React.JSX.Element | null {
  const client = useTerminalClient();
  const view = useTerminalView();
  if (client === undefined || view === undefined || (view.terminals.length === 0 && view.problem === undefined)) {
    return null;
  }
  return <TerminalList client={client} view={view} feeds={feeds} />;
}

/** Holds what was asked of the rows, so it goes when they do. */
function TerminalList({ client, view, feeds }: Readonly<{
  client: TerminalClient;
  view: NonNullable<TerminalView>;
  feeds: readonly MachineFeed[];
}>): React.JSX.Element {
  const section = useRef<HTMLElement>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [problems, setProblems] = useState<Readonly<Record<string, string>>>({});
  const [disconnectedId, setDisconnectedId] = useState<string | null>(null);
  const source = useOptionalFleetSource();
  useEffect(() => source?.subscribe((snapshot) => {
    if (snapshot.transport.state === "live") setDisconnectedId(null);
  }), [source]);
  const [cancelled, setCancelled] = useState<string | null>(null);
  const close = async (id: string, stopUpdate?: true): Promise<void> => {
    setConfirming(null);
    setProblems((current) => Object.fromEntries(Object.entries(current).filter(([other]) => other !== id)));
    const problem = await client.close(id, stopUpdate);
    if (problem !== null) setProblems((current) => ({ ...current, [id]: problem }));
  };
  /** The closed row is about to go, so focus moves to what holds the group and stays. */
  const leaveGroup = (): void => {
    const home = section.current?.parentElement;
    if (!home) return;
    home.tabIndex = -1;
    home.focus({ preventScroll: true });
  };
  const isConnected = (): boolean => source === null || source.snapshot().transport.state === "live";
  const tryClose = (id: string, stopUpdate?: true): void => {
    if (!isConnected()) {
      setDisconnectedId(id);
      return;
    }
    leaveGroup();
    void close(id, stopUpdate);
  };
  return (
    <section ref={section} className="grid gap-2 py-2" aria-label="Terminals">
      <h2 className="m-0 text-step--1 font-semibold uppercase text-ink-3">Terminals</h2>
      <ul className="m-0 grid list-none gap-2 p-0">
        {view.terminals.map((terminal) => (
          <TerminalRow key={terminal.id} terminal={terminal}
            machineName={feeds.find((feed) => feed.machine === terminal.nodeId)?.machineName ?? terminal.nodeId}
            confirming={confirming === terminal.id} problem={problems[terminal.id]} disconnected={disconnectedId === terminal.id}
            takeFocus={cancelled === terminal.id}
            onAsk={() => {
              if (!isConnected()) { setDisconnectedId(terminal.id); return; }
              setCancelled(null);
              setConfirming(terminal.id);
            }}
            onClose={() => tryClose(terminal.id)}
            onStop={() => tryClose(terminal.id, true)}
            onCancel={() => { setCancelled(terminal.id); setConfirming(null); }} />
        ))}
      </ul>
      {view.problem === undefined ? null : <p className="m-0 text-step--1 text-caution" role="alert">{view.problem}</p>}
    </section>
  );
}
