import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { MovePlan, MoveProgress, MoveStop, MoveView } from "@cairn/contract/host-move-view";

import { useOptionalAuth } from "../../app/auth.ts";
import { NeedsWebAddress } from "../../shared/components/NeedsWebAddress.tsx";
import { formatEastern } from "../../shared/easternTime.ts";
import { Button } from "../../shared/ui/button.tsx";
import { Lever } from "./Lever.tsx";
import { giveMoveYes, moveKeys, MoveJournalError, MoveProblem, MoveSignInError, readMove, requestMoveStop } from "./moveRequests.ts";

const WHILE_READY_MILLISECONDS = 5_000;
const WHILE_MOVING_MILLISECONDS = 2_000;

type Agent = MovePlan["agents"][number];

const words = {
  host: { ready: "Ready to move the host", preparing: "Preparing the host", moving: "Moving the host", moved: "Host moved", stayed: "Host not moved", pull: "Pull to move the host", risk: "May already be the host",
    now: (name: string) => `${name} is the host now`, still: (name: string) => `${name} is still the host` },
  gateways: { ready: "Ready to move the gateways", preparing: "Preparing the gateways", moving: "Moving the gateways", moved: "Gateways moved", stayed: "Gateways not moved", pull: "Pull to move the gateways", risk: "May already run the gateways",
    now: (name: string) => `The gateways run on ${name} now`, still: (name: string) => `The gateways still run on ${name}` },
};
const stepMarks = {
  waiting: { mark: "○", spoken: "waiting", tone: "text-ink-2" }, now: { mark: "●", spoken: "now", tone: "text-accent" }, done: { mark: "✓", spoken: "done", tone: "text-ok" },
  undone: { mark: "↩", spoken: "undone", tone: "text-ink-2" }, failed: { mark: "✕", spoken: "failed", tone: "text-needs-human" },
} satisfies Record<MoveProgress["steps"][number]["state"], object>;

const count = (number: number, noun: string) => `${String(number)} ${noun}${number === 1 ? "" : "s"}`;
function countAgents(agents: readonly Agent[]): string {
  const lanes = agents.filter(({ kind }) => kind === "lane").length;
  const parts = [lanes, agents.length - lanes].map((number, index) => number === 0 ? "" : count(number, index === 0 ? "lane" : "orchestrator"));
  return parts.filter(part => part !== "").join(", ") || "none";
}
const describeFiles = ({ unsavedFiles }: Agent) => unsavedFiles === null ? "not known" : count(unsavedFiles, "file");

function Row({ name, children }: Readonly<{ name: string; children: React.ReactNode }>): React.JSX.Element {
  return (
    <div className="flex flex-wrap justify-between gap-x-4 border-b border-border py-2.5">
      <dt className="text-ink-2">{name}</dt>
      <dd className="m-0 min-w-0 text-right font-medium break-words tabular-nums">{children}</dd>
    </div>
  );
}

/** With a `warning` it is open from the start, so nobody has to look for it. */
function Group({ name, summary, entries, warning }: Readonly<{ name: string; summary: string; entries: readonly string[]; warning?: string }>): React.JSX.Element {
  if (entries.length === 0) return <dl className="m-0"><Row name={name}>{summary}</Row></dl>;
  return (
    <details className="border-b border-border" open={warning !== undefined}>
      <summary className="flex min-h-11 cursor-pointer flex-wrap items-center justify-between gap-x-4 py-2.5">
        <span className="text-ink-2">{name}</span><span className="font-medium underline underline-offset-4">{summary}</span>
      </summary>
      <ul className="m-0 grid list-none gap-1 p-0 pb-3 font-mono text-step--1 break-words text-ink-2">{entries.map((entry, index) => <li key={index}>{entry}</li>)}</ul>
      {warning === undefined ? null : <p className="m-0 pb-3 text-needs-human">{warning}</p>}
    </details>
  );
}

function Plan({ plan }: Readonly<{ plan: MovePlan }>): React.JSX.Element {
  const ends = plan.agents.filter(agent => agent.ends);
  const busy = plan.agents.filter(agent => agent.busy);
  const unsaved = plan.agents.filter(({ unsavedFiles }) => unsavedFiles !== 0);
  const unknown = unsaved.filter(({ unsavedFiles }) => unsavedFiles === null).length;
  const counted = countAgents(unsaved.filter(({ unsavedFiles }) => unsavedFiles !== null));
  const place = ({ name, machine }: Agent) => `${name}, ${machine}`;
  return (
    <div className="border-t border-border">
      <dl className="m-0">
        <Row name="Moves">{plan.moves.join(", ")}</Row>
        {plan.customCodexImage === undefined ? null : <Row name="Codex image">{plan.customCodexImage}</Row>}
        <Row name="Copy checked">{formatEastern(plan.copyCheckedAt)}</Row>
        <Row name="Away">about {plan.away.minutes} min</Row>
        <Row name="Measured">{formatEastern(plan.away.measuredAt)}</Row>
      </dl>
      <Group name="Ends" summary={countAgents(ends)} entries={ends.map(place)} />
      <Group name="Busy" summary={countAgents(busy)} entries={busy.map(place)} />
      <Group name="Unsaved work" summary={unknown === 0 ? counted : `${counted === "none" ? "" : `${counted}, `}${String(unknown)} not known`} entries={unsaved.map(agent => `${place(agent)}, ${describeFiles(agent)}`)} />
      <Group name="Deletes" summary={plan.leftovers.length === 0 ? "nothing" : count(plan.leftovers.length, "leftover")} entries={plan.leftovers} />
      {plan.notReported.length === 0 ? null : <Group name="Not heard from" summary={count(plan.notReported.length, "machine")} entries={plan.notReported.map(({ name }) => name)}
        warning={`${words[plan.role].risk}. Turn ${plan.notReported.length === 1 ? "it" : "them"} on first.`} />}
      <dl className="m-0">
        <Row name="Model calls">{plan.modelCalls === "go-on" ? "go on" : "stop"}</Row>
        <Row name="Way back">{plan.wayBack}</Row>
        {plan.waitsForWindowsSignIn ? <Row name="After a power cut">waits for a Windows sign-in</Row> : null}
      </dl>
    </div>
  );
}

function resultHost(role: MovePlan["role"], progress: MoveProgress | undefined, from?: string, to?: string): string | undefined {
  if (progress?.end === "moved" && to !== undefined) return words[role].now(to);
  if (progress?.end === "stayed" && from !== undefined) return words[role].still(from);
  return undefined;
}

function Progress({ role, from, to, progress, at }: Readonly<{ role: MovePlan["role"]; from?: string; to?: string; progress: MoveProgress | undefined; at?: string }>): React.JSX.Element {
  const result = resultHost(role, progress, from, to);
  return (
    <>
      {result === undefined ? null : (
        <p className={`m-0 text-step-2 font-semibold ${progress?.end === "moved" ? "text-ok" : "text-needs-human"}`}>
          {result}
        </p>
      )}
      {progress?.reason === undefined ? null : <p className="m-0 break-words text-needs-human">{progress.reason}</p>}
      {progress?.end == null || progress.summary === undefined ? null : (
        <dl className="m-0">
          {progress.summary.stoppedAtStep === undefined || progress.end !== "stayed" ? null : <Row name="Stopped at">{progress.summary.stoppedAtStep}</Row>}
          {progress.summary.awayMilliseconds === undefined ? null : <Row name="Away">{String(progress.summary.awayMilliseconds / 1_000)} s</Row>}
          {progress.summary.connectedMachines === undefined || progress.end !== "moved" ? null : <Row name="Connected">{count(progress.summary.connectedMachines, "machine")}</Row>}
          {progress.summary.oldCopyKept === undefined || progress.end !== "moved" ? null : <Row name="Old copy">{progress.summary.oldCopyKept ? "kept" : "not kept"}</Row>}
        </dl>
      )}
      {progress?.agentsWithoutHandoff === undefined || progress.agentsWithoutHandoff.length === 0 ? null : (
        <div>
          <p className="m-0">Ended without a handoff</p>
          <ul>{progress.agentsWithoutHandoff.map(({ name, machine }, index) => <li key={index}>{name}, {machine}</li>)}</ul>
        </div>
      )}
      <ol className="m-0 grid list-none border-t border-border p-0">
        {progress?.steps.map(({ label, state, detail }, index) => (
          <li key={index} className={`flex min-h-11 flex-wrap items-center gap-x-3 border-b border-border py-2 ${state === "now" ? "font-semibold" : ""}`} aria-current={state === "now" ? "step" : undefined}>
            <span aria-hidden className={stepMarks[state].tone}>{stepMarks[state].mark}</span>
            <span className="min-w-0 flex-1 break-words">{label}<span className="sr-only">, {stepMarks[state].spoken}</span></span>
            {detail === undefined ? null : <span className="min-w-0 break-words text-ink-2">{detail}</span>}
          </li>
        ))}
      </ol>
      {at === undefined ? null : <dl className="m-0"><Row name="Yes given">{formatEastern(at)}</Row></dl>}
    </>
  );
}

const refusals = {
  changed: "New plan, look again", "already-given": "Yes already given",
  "program-silent": "Waiting for the move program", "time-over": "Checking the plan again", "check-failed": "Yes not counted",
};

function describeOutage(view: MoveView | undefined, error: Error): string {
  if (error instanceof MoveSignInError || error instanceof MoveJournalError) return error.message;
  if (view?.kind === "handoff" && view.pending) return "Waiting for the new machine";
  if (view?.kind === "given" && view.plan.role === "host" && view.progress?.switchBegun === true) return "Waiting for the new machine";
  if (view?.kind === "journal" && view.role === "host" && view.progress.switchBegun) return "Waiting for the new machine";
  return error instanceof MoveProblem ? error.message : "Can't reach the host";
}

/** One line on what the screen waits for, or undefined while nothing is wrong. */
function statusLine(view: MoveView | undefined, error: Error | null): string | undefined {
  // After the end nothing is awaited, whatever a later look at the page brings.
  if ((view?.kind === "given" || view?.kind === "handoff" || view?.kind === "journal") && view.progress?.end != null && !(error instanceof MoveSignInError) && !(error instanceof MoveJournalError)) return undefined;
  if (error !== null) return describeOutage(view, error);
  if (view === undefined) return "Loading";
  if (view.kind === "none") return "No move is ready";
  if (view.kind === "handoff") return view.pending ? "Finishing the move" : undefined;
  if (view.kind === "journal") return view.programSilent === true ? refusals["program-silent"] : undefined;
  if (view.kind === "waiting") return view.reason === "check-failed" ? `Not ready: ${view.because ?? "the plan can't be checked"}` : refusals[view.reason];
  if (view.kind === "ready") return undefined;
  return view.programSilent || view.progress === undefined ? refusals["program-silent"] : undefined;
}

/** What one yes led to is about the view that came with it, and says nothing about a later one. */
const viewKey = (view: MoveView | undefined): string =>
  view?.kind === "ready" ? view.digest : view?.kind === "waiting" ? view.reason : view?.kind ?? "";

function describeResult({ refused, failure }: Readonly<{ refused?: keyof typeof refusals; failure?: unknown }>): string | undefined {
  if (failure !== undefined) return failure instanceof MoveSignInError ? "Yes not saved" : "Yes not confirmed";
  return refused === undefined ? undefined : refusals[refused];
}

/** Sends the yes. `attempt` changes after each one, so the lever starts again at rest. */
function useMoveYes(view: MoveView | undefined) {
  const queryClient = useQueryClient();
  const [state, setState] = useState<Readonly<{ sending: boolean; attempt: number; result?: string | undefined; about?: string }>>({ sending: false, attempt: 0 });
  async function give(digest: string): Promise<void> {
    if (state.sending) return;
    setState({ sending: true, attempt: state.attempt });
    const { view: next, ...outcome } = await giveMoveYes(digest);
    // A read that began before the yes was saved must not put the lever back.
    await queryClient.cancelQueries({ queryKey: moveKeys.view() });
    if (next === undefined) await queryClient.invalidateQueries({ queryKey: moveKeys.view() });
    else queryClient.setQueryData(moveKeys.view(), next);
    setState({ sending: false, attempt: state.attempt + 1, result: describeResult(outcome), about: viewKey(queryClient.getQueryData<MoveView>(moveKeys.view())) });
  }
  return { sending: state.sending, attempt: state.attempt, result: state.about === viewKey(view) ? state.result : undefined, give };
}

/** Whether the plan was replaced while the screen was open. */
function usePlanReplaced(digest: string | undefined): boolean {
  const [shown, setShown] = useState(digest);
  const [replaced, setReplaced] = useState(false);
  if (digest !== undefined && digest !== shown) {
    setShown(digest);
    setReplaced(shown !== undefined);
  }
  return replaced;
}

function screenTitle(view: MoveView | undefined): string {
  if (view === undefined || view.kind === "none") return "Move";
  if (view.kind === "handoff") return words.host[view.progress?.end ?? "moving"];
  if (view.kind === "journal") return words[view.role][view.progress.end ?? (view.yesAccepted === true || view.progress.switchBegun ? "moving" : "preparing")];
  if (view.kind !== "given") return words[view.plan.role].ready;
  const begun = view.progress?.steps.some(({ state }) => state !== "waiting") === true;
  return view.progress?.end == null && !begun ? "Yes given" : words[view.plan.role][view.progress?.end ?? "moving"];
}

function planOf(view: MoveView | undefined): MovePlan | undefined {
  return view?.kind === "ready" || view?.kind === "waiting" || view?.kind === "given" ? view.plan : undefined;
}

const stopMessages = {
  accepted: "Stop requested",
  "too-late": "The move already switched and will continue.",
  changed: "The move changed. Check its progress.",
  busy: "The move is updating. Try again.",
  unavailable: "Can't save the stop request",
};

function moveHasSwitched(view: MoveView | undefined): boolean {
  if (view?.kind === "handoff") return view.progress?.end !== "stayed";
  if (view?.kind !== "given" && view?.kind !== "journal") return false;
  return view.progress?.started === true || view.progress?.end === "moved";
}

const stopFor = (view: MoveView | undefined, error: Error | null) => error === null && view !== undefined && "stop" in view ? view.stop : undefined;

function useMoveStop(view: MoveView | undefined) {
  const queryClient = useQueryClient();
  const [state, setState] = useState<Readonly<{ move: MoveStop; sending: boolean; result?: keyof typeof stopMessages; failure?: unknown }>>();
  const reference = (view !== undefined && "run" in view ? view.run : undefined) ?? stopFor(view, null);
  const ended = view !== undefined && "progress" in view && view.progress?.end != null;
  const sameMove = reference !== undefined && reference.id === state?.move.id && reference.startedAt === state?.move.startedAt;
  if (state !== undefined && (ended || view?.kind === "none" || (reference !== undefined && !sameMove))) setState(undefined);
  async function sendStop(move: MoveStop): Promise<void> {
    if (state?.sending === true) return;
    setState({ move, sending: true });
    const outcome = await requestMoveStop(move);
    setState(current => current?.move === move ? { move, sending: false, ...outcome } : current);
    await queryClient.cancelQueries({ queryKey: moveKeys.view() });
    await queryClient.invalidateQueries({ queryKey: moveKeys.view() });
  }
  let message: string | undefined;
  if (sameMove) {
    if (state?.result !== undefined) message = stopMessages[state.result];
    else if (state?.failure instanceof MoveSignInError) message = "Sign in again to stop the move";
    else if (state?.failure !== undefined) message = moveHasSwitched(view) ? stopMessages["too-late"] : "Stop request unconfirmed";
  }
  const accepted = sameMove && state?.result === "accepted";
  const answered = accepted || (sameMove && state?.result === "too-late");
  return { sendStop, sending: sameMove && state?.sending === true, accepted, answered, message };
}

function StopButton({ move, stopping, approving }: {
  move: MoveStop | undefined; stopping: ReturnType<typeof useMoveStop>; approving: boolean;
}): React.JSX.Element | null {
  if (move === undefined || stopping.answered) return null;
  return <Button type="button" variant="outline" className="min-h-11" disabled={approving || stopping.sending}
    onClick={() => { void stopping.sendStop(move); }}>Stop and go back</Button>;
}

export function MoveScreen(): React.JSX.Element {
  const local = useOptionalAuth()?.hostMode === "local";
  const queryClient = useQueryClient();
  const { data: view, error } = useQuery({
    queryKey: moveKeys.view(),
    queryFn: async ({ signal }) => {
      const next = await readMove(signal);
      const seen = queryClient.getQueryData<MoveView>(moveKeys.view());
      if (next.kind === "none" && seen?.kind === "journal" && seen.progress.end === null) return next;
      if (next.kind === "handoff" && next.pending && seen?.kind === "given" && seen.progress !== undefined
        && seen.plan.role === "host" && seen.plan.from.nodeId === next.from && seen.plan.to.nodeId === next.to && seen.at === next.at) {
        return { ...seen, programSilent: false, progress: next.progress ?? seen.progress, run: next.run ?? seen.run, stop: undefined };
      }
      if (next.kind !== "none" || (seen?.kind !== "given" && seen?.kind !== "handoff" && seen?.kind !== "journal")) return next;
      // The new machine doesn't know the move at first, and later it may have forgotten it; the screen keeps what it saw.
      if (seen.progress?.end != null) return { ...seen, recordUnreadable: next.recordUnreadable === true };
      throw new MoveProblem(refusals["program-silent"]);
    },
    // Asked again also while the connection is down: during the move the page finds the new machine this way.
    networkMode: "always", retry: false, staleTime: 0, refetchOnWindowFocus: "always",
    refetchInterval: ({ state: { data } }) => (data?.kind === "given" || data?.kind === "handoff" || data?.kind === "journal") && data.progress?.end == null ? WHILE_MOVING_MILLISECONDS : WHILE_READY_MILLISECONDS,
  });
  const { sending, attempt, result, give } = useMoveYes(view);
  const stop = stopFor(view, error);
  const stopping = useMoveStop(view);
  const replaced = usePlanReplaced(view?.kind === "ready" ? view.digest : undefined);
  const plan = planOf(view);
  const lines = new Set([statusLine(view, error), stopping.message, view?.kind === "given" ? undefined : result,
    replaced && view?.kind === "ready" && error === null ? refusals.changed : undefined]);
  return (
    <main className="mx-auto grid w-full max-w-[26rem] content-start gap-4 px-4 py-6 text-step-1" data-titlebar-screen="">
      <h1>{screenTitle(view)}</h1>
      {local && <NeedsWebAddress />}
      {plan === undefined ? null : (
        <p className="m-0 flex flex-wrap items-center gap-x-3 text-step-2 font-semibold break-words">
          <span className="min-w-0">{plan.from.name}</span><span aria-hidden className="text-ink-2">→</span><span className="sr-only">to</span><span className="min-w-0">{plan.to.name}</span>
        </p>
      )}
      {view?.kind !== "handoff" ? null : <p className="m-0 text-step-2 font-semibold break-words">{view.from} → {view.to}</p>}
      {/* Always in the page: a live region that comes with its first line may not be read out. */}
      <div role="status" className="grid gap-1 empty:absolute">
        {[...lines].map(line => line === undefined ? null : <p key={line} className="m-0">{line}</p>)}
        {view?.recordUnreadable === true ? <p className="m-0">The host record can't be read</p> : null}
        {view?.kind !== "ready" || view.lastRefusal === undefined ? null : <p className="m-0 break-words text-needs-human">Not moved: {view.lastRefusal}</p>}
      </div>
      <LostMachineHint view={view} error={error} />
      {error instanceof MoveSignInError ? <Button type="button" className="min-h-11" onClick={() => window.location.reload()}>Sign in again</Button> : null}
      {view?.kind === "given" ? <Progress role={view.plan.role} from={view.plan.from.name} to={view.plan.to.name} progress={view.progress} at={view.at} />
        : view?.kind === "handoff" ? <Progress role="host" from={view.from} to={view.to} progress={view.progress} at={view.at} />
          : view?.kind === "journal" ? <Progress role={view.role} progress={view.progress} />
          : plan === undefined ? null : <Plan plan={plan} />}
      {view?.kind !== "ready" || error !== null ? null : (
        <div className="grid gap-3 pt-2">
          {!local && <Lever key={`${view.digest}-${String(attempt)}`} label={words[view.plan.role].pull} sending={sending || stopping.sending || stopping.accepted} onPulled={() => { void give(view.digest); }} />}
          <a href="/" className="grid min-h-11 place-items-center text-ink-2">Not now</a>
        </div>
      )}
      <StopButton move={stop} stopping={stopping} approving={sending} />
    </main>
  );
}

function LostMachineHint({ view, error }: { view: MoveView | undefined; error: Error | null }): React.JSX.Element | null {
  const waitingForNew = error !== null && describeOutage(view, error) === "Waiting for the new machine";
  const interrupted = view?.kind === "handoff" ? view.pending && waitingForNew
    : (view?.kind === "given" || view?.kind === "journal") && view.progress?.started === true
      && view.progress.end === null && (view.programSilent === true || waitingForNew || error instanceof MoveJournalError);
  return interrupted ? <p className="m-0 text-ink-2">
    Only if the new machine is lost for good, check <code>cairn role-move status</code> on the machine that holds the record.
    After recovery, the newer record blocks it when it starts or restarts and hears from the fleet.
    It can still start offline. If it is already running, stop it or block its access before reconnecting.
  </p> : null;
}
