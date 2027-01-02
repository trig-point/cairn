import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useRouter } from "@tanstack/react-router";
import { checkOffered, machineUpdateOutcome, machineUpdateStanding, updateBlockedReason, updateLine, updateReason, type MachineUpdateRun } from "@cairn/contract";

import {
  isUpdateShown,
  updatedBuildLabel,
  updateOffer,
  useMachineUpdateClient,
  useMachineUpdateView,
  useSeenUpdates,
  useShownUpdates,
  useUpdateExpiryNow,
  type SeenUpdate,
  type UpdatableMachine,
} from "../fleet/machine-updates.ts";
import type { MachineFeed } from "../fleet/model.ts";

function CopyUpdateCommand({ command, canAct }: Readonly<{ command: string; canAct: () => boolean }>): React.JSX.Element {
  const [result, setResult] = useState<Readonly<{ command: string; text: string }>>();
  const copy = async (): Promise<void> => {
    if (!canAct()) return;
    try {
      await navigator.clipboard.writeText(command);
      setResult({ command, text: "Copied" });
    } catch (error: unknown) {
      console.error("Copying the update command failed", error);
      setResult({ command, text: "Copy failed" });
    }
  };
  return (
    <button type="button" className="button-quiet pointer-coarse:min-h-[44px]" disabled={!canAct()} onClick={() => void copy()}>
      {result?.command === command ? result.text : "Copy update command"}
    </button>
  );
}

function RunUpdate({ nodeId, build, canAct }: Readonly<{ nodeId: string; build: string; canAct: () => boolean }>): React.JSX.Element {
  const client = useMachineUpdateClient();
  const view = useMachineUpdateView();
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string>();
  const run = view?.runs.find((candidate) => candidate.nodeId === nodeId);
  const start = async (): Promise<void> => {
    if (!canAct()) return;
    setStarting(true);
    setProblem(undefined);
    const ended = run !== undefined && machineUpdateOutcome(run) !== "unfinished" ? run.id : undefined;
    const started = await client?.run(nodeId, build, ended) ?? "Not sent";
    setStarting(false);
    if (typeof started === "string") setProblem(started);
  };
  return (
    <>
      <button type="button" className="button-quiet pointer-coarse:min-h-[44px]" disabled={!canAct() || starting || view?.connected !== true}
        onClick={() => void start()}>
        {starting ? "Starting" : "Update"}
      </button>
      {problem === undefined ? null : <span role="alert">{problem}</span>}
    </>
  );
}

function CheckAgain({ nodeId, runId, canAct }: Readonly<{ nodeId: string; runId: string; canAct: () => boolean }>): React.JSX.Element {
  const client = useMachineUpdateClient();
  const connected = useMachineUpdateView()?.connected === true;
  const [problem, setProblem] = useState<string>();
  const check = async (): Promise<void> => {
    if (!canAct()) return;
    setProblem(undefined);
    const started = await client?.check(nodeId, runId) ?? "Not sent";
    if (typeof started === "string") setProblem(started);
  };
  return (
    <>
      <button type="button" className="button-quiet pointer-coarse:min-h-[44px]" disabled={!canAct() || !connected} onClick={() => void check()}>
        Check again
      </button>
      {problem === undefined ? null : <span role="alert">{problem}</span>}
    </>
  );
}

/** Storybook and static renders have no router, so the link falls back to a plain anchor. */
function UpdateTerminalLink({ terminalId }: Readonly<{ terminalId: string }>): React.JSX.Element {
  const router = useRouter({ warn: false }) as unknown;
  const className = "inline-flex items-center underline pointer-coarse:min-h-[44px]";
  return router === null || router === undefined
    ? <a className={className} href={`/terminals/${terminalId}`}>Open terminal</a>
    : <Link className={className} to="/terminals/$terminalId" params={{ terminalId }}>Open terminal</Link>;
}

function UpdateOutput({ run, canAct }: Readonly<{ run: MachineUpdateRun; canAct: () => boolean }>): React.JSX.Element | null {
  const client = useMachineUpdateClient();
  const connected = useMachineUpdateView()?.connected === true;
  // Off while disconnected, so a read cut off by a lost connection is made again.
  const output = useQuery({ queryKey: ["machine-update-output", run.id], retry: false, enabled: connected && canAct(), queryFn: async () => {
    if (!canAct()) throw new Error("Output not read");
    const read = await client?.output(run.nodeId) ?? "Output not read";
    if (typeof read === "string") throw new Error(read);
    return read;
  } });
  if (output.data === undefined) return output.error === null || !connected ? null : <span>{output.error.message}</span>;
  if (output.data.runId !== run.id) return null;
  return (
    <details className="w-full">
      <summary className="cursor-pointer">{`Output (code ${String(run.exitCode)})`}</summary>
      <pre className="m-0 mt-2 max-h-[40dvh] overflow-auto whitespace-pre-wrap font-mono text-step--1 wrap-anywhere">{output.data.output}</pre>
    </details>
  );
}

/** Moves focus off a Dismiss button that is about to unmount, so keyboard activation never drops focus to document.body. */
function moveFocusBeforeDismiss(button: HTMLButtonElement): void {
  const container = button.closest<HTMLElement>('ul[aria-label="Machine updates"], footer[aria-label="Machine feeds"]');
  if (container !== null) {
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('button[data-update-dismiss=""]')];
    const index = buttons.indexOf(button);
    const neighbor = index === -1 ? undefined : (buttons[index + 1] ?? buttons[index - 1]);
    if (neighbor !== undefined) {
      neighbor.focus();
      return;
    }
  }
  const fallback = button.closest<HTMLElement>('main, [role="tabpanel"], aside, [role="region"]');
  if (fallback !== null) {
    if (!fallback.hasAttribute("tabindex")) fallback.setAttribute("tabindex", "-1");
    fallback.focus();
  }
}

function DismissUpdate({ run, name, canAct }: Readonly<{ run: MachineUpdateRun; name: string; canAct: () => boolean }>): React.JSX.Element {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const dismiss = useSeenUpdates((state) => state.dismiss);
  useLayoutEffect(() => {
    const button = buttonRef.current;
    return () => {
      if (button !== null && document.activeElement === button) moveFocusBeforeDismiss(button);
    };
  }, []);
  return (
    <button ref={buttonRef} type="button" className="button-quiet pointer-coarse:min-h-[44px]" data-update-dismiss=""
      aria-label={`Dismiss update for ${name}`} disabled={!canAct()}
      onClick={(event) => { if (canAct()) { moveFocusBeforeDismiss(event.currentTarget); dismiss(run.nodeId, run.id); } }}>
      Dismiss
    </button>
  );
}

/** The run this browser last saw going on the machine, and when it reached "updated". */
function useSeenRun(nodeId: string | undefined, run: MachineUpdateRun | undefined, now: number): SeenUpdate | undefined {
  const see = useSeenUpdates((state) => state.see);
  const markCompleted = useSeenUpdates((state) => state.markCompleted);
  const seen = useSeenUpdates((state) => run === undefined ? undefined : state.seen[run.nodeId]);
  const outcome = run === undefined ? undefined : machineUpdateOutcome(run);
  const going = outcome === "unfinished" || outcome === "waiting" || outcome === "checking";
  const goingRunId = run !== undefined && going ? run.id : undefined;
  const completedRunId = run !== undefined
    && outcome === "updated"
    && seen?.runId === run.id
    && seen.dismissed !== true
    && (seen.completedAt === undefined || seen.completedAt > now)
    ? run.id
    : undefined;
  // Never on the mark itself: where storage cannot be written, two updates would rewrite each other's for good.
  useEffect(() => {
    if (goingRunId !== undefined && nodeId !== undefined) see(nodeId, goingRunId);
  }, [goingRunId, nodeId, see]);
  useEffect(() => {
    if (completedRunId !== undefined && nodeId !== undefined) markCompleted(nodeId, completedRunId);
  }, [completedRunId, nodeId, markCompleted]);
  return seen;
}

/** Why the last update failed, and Update or the command to copy. */
function UpdateOffer({ machine, offer, failure, canAct }: Readonly<{
  machine: UpdatableMachine;
  offer: ReturnType<typeof updateOffer>;
  failure: MachineUpdateRun | undefined;
  canAct: () => boolean;
}>): React.JSX.Element {
  const client = useMachineUpdateClient();
  const canRun = offer === "run" && client !== undefined && machine.updateBuild !== undefined;
  const blocked = updateBlockedReason(machine);
  const reason = failure === undefined ? undefined : updateReason(failure, offer !== undefined);
  return (
    <div className="inline-flex flex-wrap items-center gap-2">
      {failure === undefined ? null : <span role="status" className="text-caution">{updateLine(failure)}</span>}
      {reason === undefined ? null : <span className="wrap-anywhere">{reason}</span>}
      {blocked === undefined ? null : <span>{blocked}</span>}
      {failure !== undefined && checkOffered(failure) ? <CheckAgain key={failure.id} nodeId={failure.nodeId} runId={failure.id} canAct={canAct} /> : null}
      {canRun && machine.machine !== undefined && machine.updateBuild !== undefined
        ? <RunUpdate key={machine.machine} nodeId={machine.machine} build={machine.updateBuild} canAct={canAct} /> : null}
      {machine.updateCommand !== undefined && offer !== undefined && (!canRun || failure !== undefined)
        ? <CopyUpdateCommand command={machine.updateCommand} canAct={canAct} /> : null}
      {failure?.state === "exited" && failure.check === undefined ? <UpdateOutput run={failure} canAct={canAct} /> : null}
    </div>
  );
}

/**
 * How a machine's update stands, or what it offers: Update, the command to copy, or why there is neither.
 */
export function UpdateCairn({ machine, canAct = () => true }: Readonly<{ machine: UpdatableMachine; canAct?: () => boolean }>): React.JSX.Element | null {
  const view = useMachineUpdateView();
  const run = view?.runs.find(({ nodeId }) => nodeId === machine.machine);
  const now = useUpdateExpiryNow(run === undefined ? undefined : [run]);
  const seen = useSeenRun(machine.machine, run, now);
  const outcome = run === undefined ? undefined : machineUpdateOutcome(run);
  const standing = machineUpdateStanding(machine, run);
  if (standing === undefined) return null;
  // The host has no update button yet, so its row only says what stands.
  if (standing.kind === "host") return <span className="text-step--1 text-ink-2">{standing.text}</span>;
  if (standing.kind === "checking") return <span role="status">{view?.problem ?? run?.check?.reason ?? "Checking"}</span>;
  if (standing.kind === "updating") {
    return (
      <span className="inline-flex flex-wrap items-center gap-2">
        <span role="status">{view?.problem ?? "Updating"}</span>
        {outcome === "unfinished" && run?.terminalId !== undefined && run.state !== "opening" ? <UpdateTerminalLink terminalId={run.terminalId} /> : null}
      </span>
    );
  }
  if (standing.kind === "updated") {
    if (run === undefined || !isUpdateShown(run, seen, now)) return null;
    return (
      <span className="inline-flex flex-wrap items-center gap-2" data-update-standing="updated">
        <span role="status" className="text-ok">{updatedBuildLabel(run)}</span>
        {run.check?.reason === undefined ? null : <span>{run.check.reason}</span>}
        <DismissUpdate run={run} name={machine.machineName ?? machine.machine ?? run.nodeId} canAct={canAct} />
      </span>
    );
  }
  if (standing.failure === undefined && machine.machine === undefined) return null;
  return <UpdateOffer machine={machine} offer={updateOffer(machine, run)} failure={standing.failure} canAct={canAct} />;
}

/** One line for each machine with an update to tell about, for a list of agents that has no machine lines. */
export function MachineUpdateLines({ feeds, canAct }: Readonly<{ feeds: readonly MachineFeed[]; canAct?: (feed: MachineFeed) => boolean }>): React.JSX.Element | null {
  const shown = useShownUpdates(feeds);
  const listed = feeds.filter(({ machine }) => shown.has(machine));
  if (listed.length === 0) return null;
  return (
    <ul className="m-0 grid list-none gap-2 p-0 py-2 text-step--1 text-ink" aria-label="Machine updates">
      {listed.map((feed) => (
        <li key={feed.machine} className="flex flex-wrap items-center gap-2">
          <strong>{feed.machineName ?? feed.machine}</strong>
          <UpdateCairn machine={feed} canAct={() => canAct?.(feed) ?? true} />
        </li>
      ))}
    </ul>
  );
}
