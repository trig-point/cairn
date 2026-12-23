import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { AskResult, OperatorAsk } from "@cairn/contract";
import { useFleetSnapshot } from "../../features/fleet/index.ts";
import { AskRefusal } from "../../features/transport/index.ts";
import { TerminalPanel, type TerminalFrameProps } from "../../features/terminal/index.ts";
import { useTerminalClient } from "../../shared/fleet/terminals.ts";
import { Button } from "../../shared/ui/button.tsx";
import { askQueryKey, useAskSession } from "../operator-asks.tsx";
import { endedRunId, markedParts, runEnded, runLine, type AskRunReading } from "./askCommandModel.ts";

const SIGN_IN_AGAIN = "Sign in again";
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
  return <details>
    <summary className="cursor-pointer">Output</summary>
    <pre className="m-0 mt-2 whitespace-pre-wrap font-mono text-step--1 wrap-anywhere">{output.data.output}</pre>
  </details>;
}

function CloseRun({ askId, terminalId }: { askId: string; terminalId: string }): React.JSX.Element | null {
  const terminals = useTerminalClient();
  const { connection } = useAskSession();
  const queryClient = useQueryClient();
  // "always": a click held for the network would act later, with no click at that moment.
  const close = useMutation({ networkMode: "always", mutationFn: async () => await terminals?.close(terminalId) ?? null,
    onSettled: () => queryClient.invalidateQueries({ queryKey: [...askQueryKey(connection), "detail", askId] }) });
  if (terminals === undefined) return null;
  return <>
    <Button variant="outline" disabled={close.isPending} onClick={() => close.mutate()}>{close.isPending ? "Closing" : "Close"}</Button>
    {close.data != null && <p className="m-0" role="alert">{close.data === "Operator sign-in required" ? SIGN_IN_AGAIN : close.data}</p>}
  </>;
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

const SHELL_FIELD = ".xterm-helper-textarea";

/** A tap on the key bar leaves the focus in a reply, where a password typed next would land. */
function takeFocus(event: React.MouseEvent<HTMLElement>): void {
  const box = event.currentTarget.closest("[data-ask-terminal]");
  const focused = document.activeElement;
  if (focused?.matches("input, textarea, [contenteditable]") === true && box?.contains(focused) === false) {
    const shell = box.querySelector<HTMLElement>(SHELL_FIELD);
    // A terminal still loading has no field to take the focus, and the reply must not keep it.
    if (shell === null) (focused as HTMLElement).blur();
    else shell.focus({ preventScroll: true });
  }
}

const showBox = (box: Element): void => box.scrollIntoView({ block: "nearest" });

/** A keyboard that opens over the focused terminal would cover it. A reply's keyboard moves nothing. */
function keepInSight(box: HTMLDivElement | null): (() => void) | undefined {
  if (box === null) return undefined;
  const resized = (): void => {
    const focused = document.activeElement;
    if (box.contains(focused) && focused?.matches(SHELL_FIELD) === true) showBox(box);
  };
  window.addEventListener("resize", resized);
  window.visualViewport?.addEventListener("resize", resized);
  return () => {
    window.removeEventListener("resize", resized);
    window.visualViewport?.removeEventListener("resize", resized);
  };
}

function CardTerminalFrame({ pane, notice, keyRow, stopped, gone }: TerminalFrameProps): React.JSX.Element {
  const { askId, onGone } = useContext(CardTerminal);
  const noticeShown = useNoticeAfterRead(askId, stopped, gone);
  useEffect(() => { if (gone) onGone(); }, [gone, onGone]);
  return <>
    <div className="relative min-h-0 flex-1">
      <div className="absolute inset-0 overflow-hidden">{pane}</div>
      {noticeShown && notice}
    </div>
    {keyRow !== null && <div onClickCapture={takeFocus}>{keyRow}</div>}
  </>;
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
  const feed = fleet.data?.feeds.find(candidate => candidate.machine === command.nodeId);
  const away = feed !== undefined && feed.feed !== "live";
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
      {/* Run keeps its place: a late tap on a button that took another's place would start the command again. */}
      {open && !changed && <Button disabled={going || click.isPending || away || connection === 0}
        onClick={() => click.mutate()}>{click.isPending ? "Starting" : "Run"}</Button>}
      {(run?.state === "sending" || run?.state === "running") && run.terminalId !== undefined && goneRun !== run.id && <>
        <Link className="underline" to="/terminals/$terminalId" params={{ terminalId: run.terminalId }}>Open terminal</Link>
        <CloseRun key={run.id} askId={ask.id} terminalId={run.terminalId} />
      </>}
    </div>
    {!boxed && result}
    {/* The terminal says so itself. */}
    {open && away && !(boxed && terminalId !== undefined) && <p className="m-0" role="status">{command.nodeId} is offline</p>}
    {click.error !== null && <p className="m-0" role="alert">
      {click.error instanceof AskRefusal && click.error.code === "unauthorized" ? SIGN_IN_AGAIN : click.error.message}
    </p>}
    {boxed && <div ref={keepInSight} data-ask-terminal className="flex h-[360px] min-w-0 flex-col gap-1"
      onFocus={event => { if (event.target.matches(SHELL_FIELD)) showBox(event.currentTarget); }}>
      {terminalId === undefined ? <div className="min-h-0 overflow-y-auto">{result}</div> : <>
        {result}
        <CardTerminal.Provider value={{ askId: ask.id, onGone }}>
          <TerminalPanel key={run.id} id={terminalId} frame={CardTerminalFrame} waiting={null} />
        </CardTerminal.Provider>
      </>}
    </div>}
  </section>;
}
