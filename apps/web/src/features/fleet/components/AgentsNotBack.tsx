import { RESTART_UNFINISHED_REASONS } from "@cairn/contract";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";

import type { AgentRestartsClient, MachineRestarts } from "../../../shared/fleet/agent-restarts.ts";
import { railClockTime } from "../rowReadings.ts";
import type { AgentRow, MachineFeed } from "../types.js";
import { ROW_BUTTON_CLASS } from "./rowButtonClass.ts";

const AgentRestartsContext = createContext<AgentRestartsClient | undefined>(undefined);
export const AgentRestartsProvider = AgentRestartsContext.Provider;

// A list still being worked out can change with no sign on the page.
const REREAD_MS = 10_000;

/** `detail` is the host's or transport's own wording, kept to the tooltip. */
type Problem = { text: "No answer" | "Not dismissed"; detail: string | undefined };
type Failed = { cairnAgentId: string; detail: string | undefined };

const entriesOf = (list: MachineRestarts | undefined) => list?.state === "listed" ? list.entries ?? [] : [];
const isUnfinished = (list: MachineRestarts | undefined): boolean =>
  list?.state === "waiting" || entriesOf(list).some((entry) => RESTART_UNFINISHED_REASONS.includes(entry.reason));
const words = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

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
      live={feed.feed === "live"}
      // Nothing announces a new list, so it is read again on a reconnect or an agent change.
      revision={JSON.stringify([feed.feed, feed.since, feed.rosterComplete,
        agents.filter((agent) => agent.machine === feed.machine).map((agent) => agent.occurrenceId ?? agent.id).sort()])}
      request={request}
    />
  ))}</>;
}

/** One machine's list, read one request at a time; a failed or silent read keeps what was shown. */
function useNotBack(nodeId: string, revision: string, request: AgentRestartsClient | undefined) {
  const [list, setList] = useState<MachineRestarts>();
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  // Kept apart from a read's problem: the read that follows a failed dismissal must not clear it.
  const [failed, setFailed] = useState<Failed>();
  const held = useRef<{ list?: MachineRestarts; reading: boolean; again: boolean; mounted: boolean;
    timer?: ReturnType<typeof setTimeout> }>({ reading: false, again: false, mounted: true });
  const client = useRef(request);
  client.current = request;

  const read = useCallback(function read(): void {
    const state = held.current;
    const ask = client.current;
    clearTimeout(state.timer);
    if (ask === undefined || !state.mounted) return;
    if (state.reading) {
      state.again = true;
      return;
    }
    state.reading = true;
    void ask(nodeId).then((reply) => {
      if (reply.state === "no-answer") {
        setProblem({ text: "No answer", detail: reply.reason });
        return;
      }
      state.list = reply;
      setList(reply);
      setProblem(undefined);
    }, (cause: unknown) => {
      console.error("Reading the agents that did not come back failed", cause);
      setProblem({ text: "No answer", detail: words(cause) });
    }).finally(() => {
      state.reading = false;
      if (!state.mounted) return;
      if (state.again) {
        state.again = false;
        read();
      } else if (isUnfinished(state.list)) state.timer = setTimeout(read, REREAD_MS);
    });
  }, [nodeId]);

  useEffect(() => {
    const state = held.current;
    state.mounted = true;
    return () => {
      state.mounted = false;
      clearTimeout(state.timer);
    };
  }, []);
  useEffect(() => { read(); }, [read, request, revision]);

  async function dismiss(cairnAgentId: string): Promise<void> {
    if (request === undefined) return;
    setBusy(true);
    setFailed(undefined);
    try {
      const reply = await request(nodeId, cairnAgentId);
      if (reply.state === "no-answer") {
        setFailed({ cairnAgentId, detail: reply.reason });
        read();
      } else {
        held.current.list = reply;
        setList(reply);
        setProblem(undefined);
        if (reply.refused !== undefined) setFailed({ cairnAgentId, detail: reply.refused });
      }
    } catch (cause) {
      console.error("Dismissing an entry failed", cause);
      setFailed({ cairnAgentId, detail: words(cause) });
      read();
    } finally {
      setBusy(false);
    }
  }

  // Said only while the entry it is about is still listed.
  const notDismissed: Problem | undefined = entriesOf(list).some((entry) => entry.cairnAgentId === failed?.cairnAgentId)
    ? { text: "Not dismissed", detail: failed?.detail } : undefined;
  return { list, problem: notDismissed ?? problem, busy, dismiss };
}

function MachineNotBack({ nodeId, name, live, revision, request }: {
  nodeId: string;
  name: string;
  live: boolean;
  revision: string;
  request: AgentRestartsClient | undefined;
}): React.JSX.Element | null {
  const { list, problem, busy, dismiss } = useNotBack(nodeId, revision, request);
  const entries = entriesOf(list);
  const waiting = list?.state === "waiting";
  const shown = waiting || entries.length > 0;
  // A machine that is offline with nothing listed is already named by the page's machine notices.
  const notice = problem !== undefined && (live || shown) ? problem : undefined;
  if (!shown && notice === undefined) return null;
  return (
    <section className="px-4 py-1" aria-label={`Not back on ${name}`}>
      <h2 className="text-step--1">{name}{waiting ? ": Restarting agents" : entries.length === 0 ? "" : ": Not back"}</h2>
      {notice !== undefined && <p role="alert" title={notice.detail}>{notice.text}</p>}
      {entries.length > 0 && <ul>
        {entries.map((entry) => (
          <li key={entry.cairnAgentId} className="py-1">
            {entry.name ?? entry.cairnAgentId} · {entry.reason}
            {list?.since === undefined ? "" : ` · since ${sinceText(list.since)}`}
            <button className={ROW_BUTTON_CLASS} type="button" disabled={busy || request === undefined}
              onClick={() => void dismiss(entry.cairnAgentId)}>Dismiss</button>
            {entry.command !== undefined && <ResumeCommand command={entry.command} />}
          </li>
        ))}
      </ul>}
    </section>
  );
}

/** The time, with the date in front when it was not today. */
function sinceText(since: string): string {
  const at = new Date(since);
  if (at.toDateString() === new Date().toDateString()) return railClockTime(since);
  return `${new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(at)}, ${railClockTime(since)}`;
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
      <button className={ROW_BUTTON_CLASS} type="button" onClick={() => void copy()}>{copied ?? "Copy"}</button>
    </div>
  );
}
