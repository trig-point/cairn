import { createContext, useContext, useEffect, useState } from "react";

import type { AgentRestartsClient, MachineRestarts } from "../../../shared/fleet/agent-restarts.ts";
import { railClockTime } from "../rowReadings.ts";
import type { AgentRow, MachineFeed } from "../types.js";

const AgentRestartsContext = createContext<AgentRestartsClient | undefined>(undefined);
export const AgentRestartsProvider = AgentRestartsContext.Provider;

// A list still being worked out can change with no sign on the page.
const WAITING_RETRY_MS = 10_000;
const BUTTON = "ml-2 text-accent underline disabled:opacity-50 pointer-coarse:min-h-11 pointer-coarse:min-w-11";

/** The agents each machine did not bring back after a restart, whether or not any of its agents is alive. */
export function AgentsNotBack({ machines, agents }: {
  machines: readonly MachineFeed[];
  agents: readonly AgentRow[];
}): React.JSX.Element | null {
  const request = useContext(AgentRestartsContext);
  return <>{machines.map((feed) => (
    <MachineNotBack
      key={feed.machine}
      nodeId={feed.machine}
      name={feed.machineName ?? feed.machine}
      // Nothing announces a new list, so it is read again on a reconnect or an agent change.
      revision={JSON.stringify([feed.feed, feed.since, feed.rosterComplete,
        agents.filter((agent) => agent.machine === feed.machine).map((agent) => agent.occurrenceId ?? agent.id).sort()])}
      request={request}
    />
  ))}</>;
}

function MachineNotBack({ nodeId, name, revision, request }: {
  nodeId: string;
  name: string;
  revision: string;
  request: AgentRestartsClient | undefined;
}): React.JSX.Element | null {
  const [list, setList] = useState<MachineRestarts>();
  const [loadError, setLoadError] = useState<string>();
  const [refusal, setRefusal] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [dismissals, setDismissals] = useState(0);

  useEffect(() => {
    if (request === undefined) return undefined;
    let current = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const load = (): void => {
      void request(nodeId).then((reply) => {
        if (!current) return;
        setList(reply);
        setLoadError(undefined);
        if (reply.state === "waiting") retry = setTimeout(load, WAITING_RETRY_MS);
      }, (cause: unknown) => {
        if (current) setLoadError(cause instanceof Error ? cause.message : String(cause));
      });
    };
    load();
    return () => { current = false; clearTimeout(retry); };
  }, [request, nodeId, revision, dismissals]);

  async function dismiss(cairnAgentId: string): Promise<void> {
    if (request === undefined) return;
    setBusy(true);
    setRefusal(undefined);
    try {
      const reply = await request(nodeId, cairnAgentId);
      if (reply.state === "no-answer") setRefusal(reply.reason ?? "No answer");
      else {
        setList(reply);
        setRefusal(reply.refused);
      }
      // A read sent before the dismissal would put the entry back.
      setDismissals((count) => count + 1);
    } catch (cause) {
      console.error("Dismissing an entry failed", cause);
      setRefusal(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  const entries = list?.state === "listed" ? list.entries ?? [] : [];
  const waiting = list?.state === "waiting";
  if (!waiting && entries.length === 0 && loadError === undefined && refusal === undefined) return null;
  return (
    <section className="px-4 py-1" aria-label={`Not back on ${name}`}>
      <h2 className="text-step--1">{name}{waiting ? ": Waiting for Herdr" : entries.length === 0 ? "" : ": Not back"}</h2>
      {loadError !== undefined && <p role="alert">{loadError}</p>}
      {refusal !== undefined && <p role="alert">{refusal}</p>}
      {entries.length > 0 && <ul>
        {entries.map((entry) => (
          <li key={entry.cairnAgentId} className="py-1">
            {entry.name ?? entry.cairnAgentId} · {entry.reason}
            {list?.since === undefined ? "" : ` · since ${railClockTime(list.since)}`}
            <button className={BUTTON} type="button" disabled={busy || request === undefined}
              onClick={() => void dismiss(entry.cairnAgentId)}>Dismiss</button>
            {entry.command !== undefined && <ResumeCommand command={entry.command} />}
          </li>
        ))}
      </ul>}
    </section>
  );
}

function ResumeCommand({ command }: { command: string }): React.JSX.Element {
  const [copied, setCopied] = useState<"Copied" | "Copy failed">();
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied("Copied");
    } catch (error: unknown) {
      console.error("Copying the resume command failed", error);
      setCopied("Copy failed");
    }
  };
  return (
    <div>
      <code className="break-all">{command}</code>
      <button className={BUTTON} type="button" onClick={() => void copy()}>{copied ?? "Copy"}</button>
    </div>
  );
}
