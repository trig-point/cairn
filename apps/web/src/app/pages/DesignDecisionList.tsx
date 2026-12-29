import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { OPERATOR_ASKS_PATH, type DesignDecisionSummary } from "@cairn/contract";
import type { OperatorAskClient } from "../../features/transport/index.ts";
import { easternTime } from "../../shared/easternTime.ts";
import { ASK_POLL_MILLISECONDS, askQueryKey } from "../operator-asks.tsx";

function QuestionLink({ askId, label }: { askId: string; label: string }): React.JSX.Element {
  return <Link className="mr-3 underline" to={`${OPERATOR_ASKS_PATH}/$askId`} params={{ askId }}>{label}</Link>;
}

function DecisionRow({ decision, wanted, show }: { decision: DesignDecisionSummary; wanted: boolean; show: (id: string) => void }): React.JSX.Element {
  const { words, chose, proposal, how, saidAt, tickets, writtenBy, node, openAsk, ended, replaces, question } = decision;
  const row = useRef<HTMLLIElement>(null);
  // Once for each pick, so a later render does not move the page under the reader.
  useEffect(() => { if (wanted) row.current?.scrollIntoView(); }, [wanted]);
  return <li className="min-w-0 rounded border border-border p-4" ref={row}>
    <p className="m-0 whitespace-pre-wrap break-words">{words === "" ? `Chose ${chose}` : chose === undefined && how === "chosen" ? `Chose ${words}` : words}</p>
    {proposal !== undefined && <p className="m-0 whitespace-pre-wrap break-words text-ink-2">Agent: {proposal}</p>}
    <p className="m-0 break-words text-ink-2">
      <time dateTime={saidAt}>{easternTime.format(new Date(saidAt))} ET</time> · {ended === undefined ? "In force"
        : ended.replacedBy === undefined ? "Ended" : <button type="button" className="underline" onClick={() => show(ended.replacedBy!)}>Replaced</button>}
      {tickets.length > 0 && ` · ${tickets.join(", ")}`} · {writtenBy ?? "Unnamed agent"} ({node})
    </p>
    {replaces !== undefined && <button type="button" className="mr-3 underline" onClick={() => show(replaces)}>Replaces</button>}
    {question !== undefined && <QuestionLink askId={question} label="Question" />}
    {ended !== undefined && <QuestionLink askId={ended.question} label="Ended by" />}
    {openAsk !== undefined && <QuestionLink askId={openAsk} label="Open question" />}
  </li>;
}

export function DesignDecisionList({ client, connection }: { client: OperatorAskClient; connection: number }): React.JSX.Element {
  const [ended, setEnded] = useState(false);
  const [wanted, setWanted] = useState<string>();
  // The other entry can be an ended one, so those are shown too.
  const show = (id: string) => { setEnded(true); setWanted(id); };
  // Under the list key, so a saved answer reads it again.
  const read = useQuery({ queryKey: [...askQueryKey(connection), "list", "decisions", ended], retry: false, refetchInterval: ASK_POLL_MILLISECONDS,
    queryFn: async () => {
      const result = await client.request({ action: "list-decisions", ended });
      if (result.kind !== "decisions") throw new Error("Design decisions unavailable");
      return result.decisions;
    } });
  return <section className="grid gap-3" aria-label="Design decisions">
    <h2>Design decisions</h2>
    <label className="flex items-center gap-1">
      <input type="checkbox" checked={ended} onChange={event => setEnded(event.target.checked)} />
      Show ended
    </label>
    {read.isError ? <p role="alert">{read.error.message}</p> : read.data === undefined ? <p role="status">Loading decisions</p>
      : read.data.length === 0 ? <p>No design decisions</p>
        : <ul className="m-0 grid list-none gap-3 p-0">{read.data.map(decision => <DecisionRow key={decision.id} decision={decision} wanted={decision.id === wanted} show={show} />)}</ul>}
  </section>;
}
