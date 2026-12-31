import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { parsePullRequestRef } from "@cairn/contract";
import { LIFT_WHY_MAX_CHARS, type LiftedStops, type PullRequestStops, type TicketStops } from "@cairn/contract/lifted-stops";

import { formatEastern } from "../../shared/easternTime.ts";
import { Button } from "../../shared/ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../shared/ui/dialog.tsx";
import { Input } from "../../shared/ui/input.tsx";
import { Textarea } from "../../shared/ui/textarea.tsx";
import {
  START_STOPS_UNREADABLE_TEXT, liftKeys, liftPullRequestStop, liftStop, liftedStopsQueryOptions, readPullRequestStops, readTicketStops, takeBackLift,
} from "./requests.ts";

type Lift = LiftedStops["lifts"][number];
type OpenTarget = Readonly<{ kind: "start"; ticket: string }> | Readonly<{ kind: "merge"; repository: string; number: number }>;

type WaitingRow = Pick<LiftedStops["waiting"][number], "outcome" | "refused" | "workBegan">;

/** Each row's text comes from its own record, never from the switch's current state. */
function outcomeText({ outcome, refused, workBegan }: WaitingRow): string {
  if (refused) return "Refused";
  if (outcome === "started") return workBegan ? "Started, work had already begun" : "Started although it had to wait";
  return outcome === "not-sent" || outcome === "failed" ? "Not started" : "Not known whether it started";
}

function switchStatusText(state: LiftedStops["startStops"]["state"]): string {
  switch (state) {
    case "on": return "Starts with ordinary stops are refused";
    case "off": return "Ordinary start stops are off. Design decision stops still apply.";
    case "not-read": return START_STOPS_UNREADABLE_TEXT;
  }
}

function startedText(agentStarted: boolean | null): string {
  if (agentStarted === null) return "Not known whether an agent started";
  return agentStarted ? "An agent started with it" : "No agent started with it";
}

function Lines({ lines }: Readonly<{ lines: readonly string[] }>): React.JSX.Element {
  return <ul className="m-0 grid list-none gap-1 p-0 break-words text-ink-2">{lines.map((line, index) => <li key={index}>{line}</li>)}</ul>;
}

type LiftFormProps = Readonly<{
  stops: Pick<TicketStops, "holds" | "unread" | "lifted" | "advisories">;
  note: string;
  submit: (why: string, signal: AbortSignal) => Promise<void>;
  done: () => void;
}>;

function LiftForm({ stops, note, submit, done }: LiftFormProps): React.JSX.Element {
  const queryClient = useQueryClient();
  const [why, setWhy] = useState("");
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    return () => abort.abort();
  }, []);
  const lift = useMutation({
    mutationFn: () => submit(why, lifetime.current!.signal),
    onSuccess: done,
    onSettled: () => queryClient.invalidateQueries({ queryKey: liftKeys.all() }),
  });
  const liftable = stops.holds.filter((hold) => hold.liftable);
  const nothing = stops.holds.length === 0 && stops.unread.length === 0;
  return <>
    <Lines lines={stops.holds.map((hold) => hold.liftable ? hold.text : `${hold.text} (can't be lifted)`)} />
    <Lines lines={stops.unread} />
    <Lines lines={stops.advisories ?? []} />
    <Lines lines={stops.lifted.map((each) => `Already lifted by ${each.by}: ${each.reasons.map(({ text }) => text).join(", ")}`)} />
    {nothing && <p className="m-0">Nothing to lift</p>}
    {liftable.length > 0 && <>
      <p className="m-0">{note}</p>
      <Textarea aria-label="Reason" placeholder="Reason" maxLength={LIFT_WHY_MAX_CHARS} value={why} onChange={(event) => setWhy(event.target.value)} />
      <Button disabled={why.trim() === "" || lift.isPending} onClick={() => lift.mutate()}>Lift</Button>
    </>}
    {lift.isError && <p className="m-0" role="alert">{lift.error.message}</p>}
  </>;
}

function TicketLiftDialog({ ticket, close }: Readonly<{ ticket: string; close: () => void }>): React.JSX.Element {
  // Read fresh on every open: what gets lifted is what is on the screen.
  const stops = useQuery({ queryKey: liftKeys.ticket(ticket), queryFn: ({ signal }) => readTicketStops(ticket, signal), gcTime: 0, retry: false, refetchOnWindowFocus: false });
  const data = stops.data;
  return <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
    <DialogContent>
      <DialogTitle>Lift stops on {ticket}</DialogTitle>
      <DialogDescription className="sr-only">What holds the ticket now</DialogDescription>
      {stops.isError ? <p role="alert">{stops.error.message}</p> : data === undefined ? <p role="status">Reading</p>
        : <LiftForm stops={data} note={`Future starts of ${data.ticket} stop waiting for these until you take it back, and nothing starts now`}
          submit={(why, signal) => liftStop(data, why, signal)} done={close} />}
    </DialogContent>
  </Dialog>;
}

function pullRequestNote(stops: PullRequestStops): string {
  const branch = stops.subject?.targetBranch ?? "this branch";
  const commit = stops.subject?.commit.slice(0, 7) ?? "this commit";
  return `Commit ${commit} targeting ${branch} stops waiting for these until you take it back or push a new commit`;
}

function PullRequestLiftDialog({ repository, number, close }: Readonly<{ repository: string; number: number; close: () => void }>): React.JSX.Element {
  // Read fresh on every open: what gets lifted is what is on the screen.
  const stops = useQuery({
    queryKey: liftKeys.pullRequest(repository, number),
    queryFn: ({ signal }) => readPullRequestStops(repository, number, signal),
    gcTime: 0, retry: false, refetchOnWindowFocus: false,
  });
  const data = stops.data;
  return <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
    <DialogContent>
      <DialogTitle>Lift stops on {repository}#{number}</DialogTitle>
      <DialogDescription className="sr-only">What holds the pull request now</DialogDescription>
      {stops.isError ? <p role="alert">{stops.error.message}</p> : data === undefined ? <p role="status">Reading</p>
        : <>
          {data.subject !== undefined && (
            <p className="m-0 text-ink-2">{data.subject.targetBranch}, {data.subject.commit.slice(0, 7)}</p>
          )}
          <LiftForm stops={data} note={pullRequestNote(data)} submit={(why, signal) => liftPullRequestStop(data, why, undefined, signal)} done={close} />
        </>}
    </DialogContent>
  </Dialog>;
}

function LiftEntry({ lift }: Readonly<{ lift: Lift }>): React.JSX.Element {
  const queryClient = useQueryClient();
  const takeBack = useMutation({ mutationFn: () => takeBackLift(lift.id), onSettled: () => queryClient.invalidateQueries({ queryKey: liftKeys.all() }) });
  const heading = lift.subject.kind === "merge" ? `${lift.subject.repository}#${lift.subject.number}` : lift.ticket ?? "";
  const takeBackTitle = lift.subject.kind === "merge" ? "The commit waits again at once" : "An agent that already runs isn't stopped";
  return <li className="grid min-w-0 gap-1 rounded border border-border p-4 break-words">
    <strong>{heading}</strong>
    {lift.subject.kind === "merge" && <span className="text-ink-2">{lift.subject.targetBranch}, {lift.subject.commit.slice(0, 7)}</span>}
    <span>{lift.why}</span>
    <Lines lines={lift.reasons.map(({ text }) => text)} />
    <span className="text-ink-2">{lift.by}, {formatEastern(lift.at)}</span>
    {lift.subject.kind === "start" && <span className="text-ink-2">{startedText(lift.agentStarted)}</span>}
    {lift.takenBack === undefined
      ? <Button variant="outline" title={takeBackTitle} disabled={takeBack.isPending} onClick={() => takeBack.mutate()}>Take back</Button>
      : <span>Taken back by {lift.takenBack.by}, {formatEastern(lift.takenBack.at)}</span>}
    {takeBack.isError && <span role="alert">{takeBack.error.message}</span>}
  </li>;
}

function LookupForms({ onOpen }: Readonly<{ onOpen: (target: OpenTarget) => void }>): React.JSX.Element {
  const [typedTicket, setTypedTicket] = useState("");
  const [typedPull, setTypedPull] = useState("");
  const [pullError, setPullError] = useState<string>();
  return <div className="grid gap-2">
    <form className="flex gap-2" onSubmit={(event) => {
      event.preventDefault();
      if (typedTicket.trim() !== "") onOpen({ kind: "start", ticket: typedTicket.trim().toUpperCase() });
    }}>
      <Input aria-label="Ticket key" placeholder="Ticket key" value={typedTicket} onChange={(event) => setTypedTicket(event.target.value)} />
      <Button type="submit" variant="outline">Check</Button>
    </form>
    <form className="flex gap-2" onSubmit={(event) => {
      event.preventDefault();
      const parsed = parsePullRequestRef(typedPull.trim());
      if (parsed === undefined) {
        setPullError("Give a pull request as owner/name#42");
        return;
      }
      setPullError(undefined);
      onOpen({ kind: "merge", ...parsed });
    }}>
      <Input aria-label="Pull request" placeholder="owner/repo#42" value={typedPull} onChange={(event) => { setTypedPull(event.target.value); setPullError(undefined); }} />
      <Button type="submit" variant="outline">Check</Button>
    </form>
    {pullError !== undefined && <p className="m-0" role="alert">{pullError}</p>}
  </div>;
}

export function Stops(): React.JSX.Element {
  const [open, setOpen] = useState<OpenTarget>();
  const list = useQuery(liftedStopsQueryOptions());
  return <section className="grid min-w-0 gap-3">
    <h2>Stops</h2>
    {list.isError ? <p role="alert">{list.error.message}</p> : list.data === undefined ? <p role="status">Loading stops</p> : <>
      <p className="m-0 break-words text-ink-2" role={list.data.startStops.state === "not-read" ? "alert" : undefined}>
        {switchStatusText(list.data.startStops.state)}
      </p>
      {list.data.starts === "not-read" ? <p role="alert">Recorded starts can't be read</p> : list.data.waiting.length === 0 && <p>No ticket waits</p>}
      {list.data.liftsState === "not-read" && <p role="alert">Lifted stops can't be read</p>}
      <ul className="m-0 grid list-none gap-3 p-0">
        {list.data.waiting.map((line) => <li className="grid min-w-0 gap-1 rounded border border-border p-4" key={line.ticket}>
          <strong>{line.ticket}</strong>
          <span>{outcomeText(line)}</span>
          {line.liftedSince && <span>Lifted, counts from the next start</span>}
          <Lines lines={line.reasons} />
          <Button variant="outline" onClick={() => setOpen({ kind: "start", ticket: line.ticket })}>Lift</Button>
        </li>)}
      </ul>
      {list.data.waitingPullRequests.length === 0 ? <p>No pull request waits</p> : (
        <ul className="m-0 grid list-none gap-3 p-0">
          {list.data.waitingPullRequests.map((pull) => (
            <li className="grid min-w-0 gap-1 rounded border border-border p-4" key={`${pull.repository}#${pull.number}`}>
              <strong>{pull.repository}#{pull.number}</strong>
              <span className="text-ink-2">{pull.targetBranch}, {pull.commit.slice(0, 7)}</span>
              <span className="text-ink-2">Read {formatEastern(pull.factsAt)}</span>
              <Lines lines={pull.reasons} />
              <Button variant="outline" onClick={() => setOpen({ kind: "merge", repository: pull.repository, number: pull.number })}>Lift</Button>
            </li>
          ))}
        </ul>
      )}
    </>}
    <LookupForms onOpen={setOpen} />
    <ul className="m-0 grid list-none gap-3 p-0">{list.data?.lifts.map((lift) => <LiftEntry key={lift.id} lift={lift} />)}</ul>
    {open?.kind === "start" && <TicketLiftDialog ticket={open.ticket} close={() => setOpen(undefined)} />}
    {open?.kind === "merge" && <PullRequestLiftDialog repository={open.repository} number={open.number} close={() => setOpen(undefined)} />}
  </section>;
}
