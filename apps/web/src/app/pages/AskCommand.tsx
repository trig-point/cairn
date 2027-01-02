import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CANNOT_RUN_COMMANDS, type AskResult, type OperatorAsk } from "@cairn/contract";
import { useFleetSnapshot } from "../../features/fleet/index.ts";
import { fleetForDisplay } from "../../shared/fleet/derive.ts";
import { AskRefusal } from "../../features/transport/index.ts";
import { TerminalPanel, type TerminalFrameProps } from "../../features/terminal/index.ts";
import { useTerminalClient } from "../../shared/fleet/terminals.ts";
import { Button } from "../../shared/ui/button.tsx";
import { CloseTerminal, OutputText, SIGN_IN_AGAIN, TerminalBody, TerminalBox } from "../components/RunTerminal.tsx";
import { askQueryKey, useAskSession } from "../operator-asks.tsx";
import { endedRunId, markedParts, runEnded, runLine, type AskRunReading } from "./askCommandModel.ts";

type Detail = Extract<AskResult, { kind: "detail" }>;

/** Drawn left to right whatever it holds, because a right-to-left letter would reorder what the operator reads. */
function Exact({ text }: { text: string }): React.JSX.Element {
  return <bdo dir="ltr" className="whitespace-pre-wrap font-mono wrap-anywhere">
    {markedParts(text).map((part, index) => part.code === undefined ? <span key={index}>{part.text}</span>
      : <span key={index} data-marked={part.code} className="rounded border border-caution text-caution">
        <span className="inline-block">{part.text}</span><span className="px-0.5 text-step--1">{part.code}</span>
      </span>)}
  </bdo>;
}

function Field({ name, text }: { name: string; text: string }): React.JSX.Element {
  return <div className="min-w-0">
    <dt className="text-step--1 text-ink-2">{name}</dt>
    <dd className="m-0" data-field={name}><Exact text={text} /></dd>
  </div>;
}

function RunOutput({ askId, runId }: { askId: string; runId: string }): React.JSX.Element | null {
  const { client, connection } = useAskSession();
  const output = useQuery({ queryKey: [...askQueryKey(connection), "output", askId, runId], retry: false,
    enabled: connection !== 0 && client !== undefined, queryFn: async () => {
      const result = await client?.output(askId);
      if (result?.kind !== "output") throw new Error("Output unavailable");
      return result;
    } });
  if (output.data === undefined) return output.error === null ? null : <p className="m-0" role="status">{output.error.message}</p>;
  // Another run's output can arrive after a click in another tab.
  if (output.data.runId !== runId) return null;
  return <OutputText summary="Output" text={output.data.output} />;
}

/** Holds a stopped or gone terminal's notice until the ask was read again, so the end reads as the run ending rather than a fault. */
function useNoticeAfterRead(askId: string, stopped: boolean, gone: boolean): boolean {
  const { connection } = useAskSession();
  const queryClient = useQueryClient();
  const [read, setRead] = useState<Readonly<{ failed: boolean }>>();
  useEffect(() => {
    setRead(undefined);
    if (!stopped && !gone) return;
    let current = true;
    const queryKey = [...askQueryKey(connection), "detail", askId];
    void queryClient.refetchQueries({ queryKey }).then(() => {
      if (current) setRead({ failed: queryClient.getQueryState(queryKey)?.error != null });
    });
    return () => { current = false; };
  }, [askId, connection, gone, queryClient, stopped]);
  // A gone terminal whose run still reads as going waits for a later read to record the end.
  return (!stopped && !gone) || (read !== undefined && (read.failed || !gone));
}

const CardTerminal = createContext<Readonly<{ askId: string; onGone: () => void }>>({ askId: "", onGone: () => undefined });

function CardTerminalFrame({ pane, notice, keyRow, stopped, gone }: TerminalFrameProps): React.JSX.Element {
  const { askId, onGone } = useContext(CardTerminal);
  const noticeShown = useNoticeAfterRead(askId, stopped, gone);
  useEffect(() => { if (gone) onGone(); }, [gone, onGone]);
  return <TerminalBody pane={pane} notice={noticeShown && notice} keyRow={keyRow} />;
}

/** The one command an ask offers: what runs, the Run button, and how the latest run stands. */
export function AskCommand({ ask, changed = false, panel = false }: {
  ask: OperatorAsk; changed?: boolean;
  /** Shows a running command's terminal in place. One card on a page may. */
  panel?: boolean;
}): React.JSX.Element | null {
  const { client, connection } = useAskSession();
  const queryClient = useQueryClient();
  const fleet = useFleetSnapshot();
  const { command, run } = ask;
  const detailKey = [...askQueryKey(connection), "detail", ask.id];
  const click = useMutation({
    networkMode: "always",
    mutationFn: async () => {
      // A frame handed to a dead network is delivered later. This read fails first, so no run frame is left to arrive.
      await client?.request({ action: "get", id: ask.id });
      const result = await client?.run(ask.id, ask.updatedAt, endedRunId(run));
      if (result?.kind !== "run") throw new Error("Run unconfirmed");
      return result.run;
    },
    onSuccess: async (started: AskRunReading) => {
      // A refresh that left before the click would put the earlier run back.
      await queryClient.cancelQueries({ queryKey: detailKey });
      queryClient.setQueryData<Detail>(detailKey, detail => detail && { ...detail, ask: { ...detail.ask, run: started } });
      void queryClient.invalidateQueries({ queryKey: detailKey });
    },
    onError: () => queryClient.invalidateQueries({ queryKey: detailKey }),
  });
  const { reset } = click;
  // A refusal is stale once another run shows or the ask has been read again.
  useEffect(() => { reset(); }, [run?.id, ask.updatedAt, reset]);
  const terminals = useTerminalClient();
  const terminalId = panel && run?.state === "running" ? run.terminalId : undefined;
  // The box stays until the next run, so a finger still typing does not land on a button that moved up.
  const [boxRun, setBoxRun] = useState<string>();
  if (terminalId !== undefined && terminals !== undefined && run !== undefined && boxRun !== run.id) setBoxRun(run.id);
  const [goneRun, setGoneRun] = useState<string>();
  const runId = run?.id;
  const onGone = useCallback(() => setGoneRun(runId), [runId]);
  if (command === undefined) return null;
  const going = run !== undefined && !runEnded(run);
  // Capabilities and the offline line draw from the held picture; whether Run may start reads the live feed.
  const feed = fleet.data === undefined ? undefined : fleetForDisplay(fleet.data).feeds.find(candidate => candidate.machine === command.nodeId);
  const liveFeed = fleet.data?.feeds.find(candidate => candidate.machine === command.nodeId);
  const away = feed !== undefined && feed.feed !== "live";
  const liveAway = liveFeed !== undefined && liveFeed.feed !== "live";
  // An empty list says nothing yet, and the fence hides "terminal.run" for a moment after a connect; the read stays listed.
  const listed = feed?.feed === "live" ? feed.actionCapabilities ?? [] : [];
  const cannotRun = listed.length > 0 && !listed.includes("terminal.run.read");
  const open = ask.status === "open";
  const boxed = run !== undefined && run.id === boxRun;
  const result = run === undefined ? null : <>
    <p className="m-0 font-semibold" role="status">{runLine(run)}</p>
    {run.note !== undefined && <p className="m-0 wrap-anywhere">{run.note}</p>}
    {open && run.state === "exited" && <RunOutput askId={ask.id} runId={run.id} />}
  </>;
  return <section className="grid min-w-0 gap-3 rounded border border-border p-3" aria-label="Command">
    <dl className="m-0 grid gap-2">
      <Field name="Machine" text={command.nodeId} />
      <Field name="Folder" text={command.folder} />
      <Field name="Command" text={command.text} />
      <Field name="Posted from" text={ask.machine} />
    </dl>
    <div className="flex flex-wrap items-center gap-3">
      {open && !changed && cannotRun && <p className="m-0" role="status">{CANNOT_RUN_COMMANDS}</p>}
      {/* Run keeps its place: a late tap on a button that took another's place would start the command again. */}
      {open && !changed && !cannotRun && <Button disabled={going || click.isPending || liveAway || connection === 0}
        onClick={() => click.mutate()}>{click.isPending ? "Starting" : "Run"}</Button>}
      {(run?.state === "sending" || run?.state === "running") && run.terminalId !== undefined && goneRun !== run.id && <>
        <Link className="underline" to="/terminals/$terminalId" params={{ terminalId: run.terminalId }}>Open terminal</Link>
        <CloseTerminal key={run.id} terminalId={run.terminalId} onSettled={() => queryClient.invalidateQueries({ queryKey: detailKey })} />
      </>}
    </div>
    {!boxed && result}
    {/* The terminal says so itself. */}
    {open && away && !(boxed && terminalId !== undefined) && <p className="m-0" role="status">{command.nodeId} is offline</p>}
    {click.error !== null && <p className="m-0" role="alert">
      {click.error instanceof AskRefusal && click.error.code === "unauthorized" ? SIGN_IN_AGAIN : click.error.message}
    </p>}
    {boxed && <TerminalBox>
      {terminalId === undefined ? <div className="min-h-0 overflow-y-auto">{result}</div> : <>
        {result}
        <CardTerminal.Provider value={{ askId: ask.id, onGone }}>
          <TerminalPanel key={run.id} id={terminalId} frame={CardTerminalFrame} waiting={null} />
        </CardTerminal.Provider>
      </>}
    </TerminalBox>}
  </section>;
}
