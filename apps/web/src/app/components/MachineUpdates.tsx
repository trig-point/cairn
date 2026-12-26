import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { machineUpdateOutcome, type MachineUpdateRun } from "@cairn/contract";
import { useFleetSnapshot } from "../../features/fleet/index.ts";
import { TerminalPanel, type TerminalFrameProps } from "../../features/terminal/index.ts";
import { UpdateCairn } from "../../shared/components/UpdateCairn.tsx";
import { isUpdateShown, useMachineUpdateClient, useMachineUpdateView, useUpdatePanel } from "../../shared/fleet/machine-updates.ts";
import type { MachineFeed } from "../../shared/fleet/model.ts";
import { useLayoutRange } from "../../shared/layoutRange.ts";
import { updateLine, updateReason } from "./machineUpdateText.ts";
import { CloseTerminal, OutputText, QUIET_BUTTON, TerminalBody, TerminalBox } from "./RunTerminal.tsx";

function UpdateOutput({ run }: { run: MachineUpdateRun }): React.JSX.Element | null {
  const client = useMachineUpdateClient();
  const connected = useMachineUpdateView()?.connected === true;
  // Off while there is no connection, so a read that the connection ended is made again after it is back.
  const output = useQuery({ queryKey: ["machine-update-output", run.id], retry: false, enabled: connected, queryFn: async () => {
    const read = await client?.output(run.nodeId) ?? "Output not read";
    if (typeof read === "string") throw new Error(read);
    return read;
  } });
  if (output.data === undefined) return output.error === null || !connected ? null : <p className="m-0">{output.error.message}</p>;
  if (output.data.runId !== run.id) return null;
  return <OutputText summary={`Output (code ${String(run.exitCode)})`} text={output.data.output} />;
}

const UpdateTerminalFrame = ({ pane, notice, keyRow }: TerminalFrameProps): React.JSX.Element =>
  <TerminalBody pane={pane} notice={notice} keyRow={keyRow} />;

/** The terminal of a going update. A phone opens its full page, where the keyboard does not cover it. */
function UpdateTerminal({ run, terminalId }: { run: MachineUpdateRun; terminalId: string }): React.JSX.Element {
  const inPlace = useLayoutRange() === "desktop";
  const { openRunId, open } = useUpdatePanel();
  const opened = inPlace && openRunId === run.id;
  return <>
    {inPlace ? <button type="button" className={QUIET_BUTTON} onClick={() => open(opened ? undefined : run.id)}>{opened ? "Hide terminal" : "Open terminal"}</button>
      : <Link className="inline-flex items-center underline pointer-coarse:min-h-[44px]" to="/terminals/$terminalId" params={{ terminalId }}>Open terminal</Link>}
    <CloseTerminal terminalId={terminalId} quiet />
    {opened && <div className="w-full"><TerminalBox>
      <TerminalPanel id={terminalId} frame={UpdateTerminalFrame} waiting={null} />
    </TerminalBox></div>}
  </>;
}

function UpdateRow({ run, feed }: { run: MachineUpdateRun; feed: MachineFeed | undefined }): React.JSX.Element {
  const mark = useUpdatePanel((state) => state.mark);
  const seen = useUpdatePanel((state) => state.marks[run.nodeId]?.runId === run.id);
  const outcome = machineUpdateOutcome(run);
  const going = outcome === "unfinished";
  // A later "Updated" shows only in a browser that saw the update going.
  useEffect(() => {
    if (!seen && (going || outcome === "waiting")) mark(run.nodeId, run.id, false);
  }, [going, mark, outcome, run.id, run.nodeId, seen]);
  const name = feed?.machineName ?? run.nodeId;
  const reason = outcome === "failed" ? updateReason(run, feed?.updateCommand !== undefined) : undefined;
  return <li className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1" aria-label={`Update of ${name}`}>
    <strong>{name}</strong>
    <span role="status" className={outcome === "failed" ? "text-caution" : undefined}>{updateLine(run, feed !== undefined && feed.feed !== "live")}</span>
    {reason !== undefined && <span className="wrap-anywhere">{reason}</span>}
    {going && run.terminalId !== undefined && run.state !== "opening" && <UpdateTerminal key={run.id} run={run} terminalId={run.terminalId} />}
    {outcome === "failed" && feed !== undefined && <UpdateCairn machine={feed} withCommand />}
    {!going && <button type="button" className={QUIET_BUTTON} onClick={() => mark(run.nodeId, run.id, outcome === "waiting" ? "waiting" : "ended")}>Dismiss</button>}
    {outcome === "failed" && run.state === "exited" && <div className="w-full"><UpdateOutput run={run} /></div>}
  </li>;
}

function UpdateList(): React.JSX.Element | null {
  const view = useMachineUpdateView();
  const marks = useUpdatePanel((state) => state.marks);
  const feeds = useFleetSnapshot().data?.feeds;
  // On a phone, an open output scrolls in here, so the page below keeps its room.
  const height = useLayoutRange() === "phone" ? "max-h-[25dvh]" : "max-h-[60dvh]";
  const shown = view?.runs.filter((run) => isUpdateShown(run, marks[run.nodeId])) ?? [];
  if (shown.length === 0) return null;
  return <section aria-label="Machine updates" className={`${height} overflow-y-auto border-b border-border bg-surface px-4 py-2 text-step--1`}>
    {view?.problem !== undefined && <p className="m-0 text-caution" role="alert">{view.problem}</p>}
    <ul className="m-0 grid list-none gap-2 p-0">
      {shown.map((run) => <UpdateRow key={`${run.nodeId} ${run.id}`} run={run} feed={feeds?.find(({ machine }) => machine === run.nodeId)} />)}
    </ul>
  </section>;
}

/** Every machine's going or failed update, whatever the machine now reports. Every page has it, except a phone's full-screen ones. */
export function MachineUpdates(): React.JSX.Element | null {
  return useMachineUpdateClient() === undefined ? null : <UpdateList />;
}
