import { RESTART_UNFINISHED_REASONS } from "@cairn/contract";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useRef, useState } from "react";

import type { AgentRestartsClient, MachineRestarts } from "../../../shared/fleet/agent-restarts.ts";
import { railClockTime } from "../rowReadings.ts";
import { isOpenSwitch, showsSwitch, switchReading } from "../switchWords.ts";
import type { AgentRow, MachineFeed } from "../types.js";
import { AgentRestartsContext, askRestarts, notBackKey } from "./agentRestartsContext.ts";
import { ROW_BUTTON_CLASS } from "./rowButtonClass.ts";
import { SavedSwitch } from "./SwitchActions.tsx";

export const AgentRestartsProvider = AgentRestartsContext.Provider;

// A list still being worked out can change with no sign on the page.
const REREAD_MS = 10_000;

// A machine with restarts off still lists its open switches.
const entriesOf = (list: MachineRestarts | undefined) => list?.state === "listed" || list?.state === "off" ? list.entries ?? [] : [];
const isUnfinished = (list: MachineRestarts | undefined): boolean =>
  list?.state === "waiting" || entriesOf(list).some((entry) => RESTART_UNFINISHED_REASONS.includes(entry.reason) || isOpenSwitch(entry.switch));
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
      // Nothing announces a new list, so a reconnect, an agent change or a changed switch makes it stale.
      revision={JSON.stringify([feed.feed, feed.since, feed.rosterComplete,
        agents.filter((agent) => agent.machine === feed.machine)
          .map((agent) => [agent.occurrenceId ?? agent.id, agent.agentSwitch?.id, agent.agentSwitch?.state].join(" ")).sort()])}
      request={request}
      onRows={new Set(agents.flatMap((agent) => agent.machine === feed.machine && showsSwitch(agent) ? [agent.agentSwitch!.id] : []))}
    />
  ))}</>;
}

/** One machine's list, and the entries whose dismissal did not happen. */
function useNotBack(nodeId: string, live: boolean, revision: string, request: AgentRestartsClient | undefined) {
  const queries = useQueryClient();
  const queryKey = notBackKey(nodeId);
  const [failed, setFailed] = useState<ReadonlyMap<string, string>>(new Map());
  const query = useQuery({
    queryKey,
    queryFn: () => askRestarts(request, nodeId),
    enabled: request !== undefined,
    retry: false,
    networkMode: "always",
    refetchOnMount: "always",
    refetchInterval: ({ state }) => isUnfinished(state.data) || (state.data === undefined && live) ? REREAD_MS : false,
  });

  const seen = useRef(revision);
  useEffect(() => {
    if (seen.current === revision) return;
    seen.current = revision;
    const key = { queryKey: notBackKey(nodeId), exact: true };
    // Cancelled first, or a first read still in flight would stand in for the new one.
    void queries.cancelQueries(key).then(() => queries.invalidateQueries(key));
  }, [queries, nodeId, revision]);

  const mark = (cairnAgentId: string, detail: string | undefined) => setFailed((held) => {
    const next = new Map(held);
    if (detail === undefined) next.delete(cairnAgentId);
    else next.set(cairnAgentId, detail);
    return next;
  });
  const dismissal = useMutation({
    mutationFn: (cairnAgentId: string) => askRestarts(request, nodeId, cairnAgentId),
    networkMode: "always",
    onMutate: (cairnAgentId) => mark(cairnAgentId, undefined),
    // A read that left before the dismissal must not overwrite its answer.
    onSuccess: async (reply, cairnAgentId) => {
      await queries.cancelQueries({ queryKey, exact: true });
      queries.setQueryData(queryKey, reply);
      mark(cairnAgentId, reply.refused);
    },
    onError: async (cause, cairnAgentId) => {
      console.error("Dismissing an entry failed", cause);
      mark(cairnAgentId, words(cause));
      await queries.cancelQueries({ queryKey, exact: true });
      await queries.invalidateQueries({ queryKey, exact: true });
    },
  });

  // A failure stands until a good answer, also while the next read is in flight.
  const unanswered = query.errorUpdatedAt > query.dataUpdatedAt;
  return { list: query.data, unanswered, detail: query.error?.message, failed, busy: dismissal.isPending,
    dismiss: dismissal.mutate };
}

function MachineNotBack({ nodeId, name, live, revision, request, onRows }: {
  nodeId: string;
  name: string;
  live: boolean;
  revision: string;
  request: AgentRestartsClient | undefined;
  /** The switches an agent's own row already shows. */
  onRows: ReadonlySet<string>;
}): React.JSX.Element | null {
  const { list, unanswered, detail, failed, busy, dismiss } = useNotBack(nodeId, live, revision, request);
  // The list carries every open switch; an agent that is running has not failed to come back.
  const entries = entriesOf(list).filter((entry) => entry.switch === undefined || !onRows.has(entry.switch.id));
  const waiting = list?.state === "waiting";
  const shown = waiting || entries.length > 0;
  // A machine that is offline with nothing listed is already named by the page's machine notices.
  const notice = unanswered && (live || shown);
  if (!shown && !notice) return null;
  return (
    <section className="px-4 py-1" aria-label={`Not back on ${name}`}>
      <h2 className="text-step--1">{name}{waiting ? ": Restarting agents" : entries.length === 0 ? "" : ": Not back"}</h2>
      {notice && <p role="alert" title={detail}>No answer</p>}
      {entries.length > 0 && <ul>
        {entries.map((entry) => {
          const saved = entry.switch;
          const line = saved === undefined ? undefined : switchReading(saved, { paneGone: entry.paneId === undefined })?.line;
          // An open switch has its own Cancel, which for a missing agent also removes the entry.
          const open = isOpenSwitch(saved);
          const since = list?.since === undefined ? "" : <span className="whitespace-nowrap">{` · since ${sinceText(list.since)}`}</span>;
          return (
            <li key={entry.cairnAgentId} className="py-1">
              <span className="font-semibold">{entry.name ?? entry.cairnAgentId}</span> · {saved !== undefined && open
                ? <SavedSwitch key={saved.id} nodeId={nodeId} saved={saved} paneGone={entry.paneId === undefined}>{since}</SavedSwitch>
                : <>{line ?? entry.reason}{since}</>}
              {!open && <button className={ROW_BUTTON_CLASS} type="button" disabled={busy || request === undefined}
                onClick={() => dismiss(entry.cairnAgentId)}>Dismiss</button>}
              {failed.has(entry.cairnAgentId) && <span role="alert" className="ml-2" title={failed.get(entry.cairnAgentId)}>Not dismissed</span>}
              {!open && entry.command !== undefined && <ResumeCommand command={entry.command} />}
            </li>
          );
        })}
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
