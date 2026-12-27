import { useState } from "react";
import { machineUpdateOutcome } from "@cairn/contract";

import { updateOffer, useMachineUpdateClient, useMachineUpdateView, useUpdatePanel, type UpdatableMachine } from "../fleet/machine-updates.ts";

function CopyUpdateCommand({ command }: Readonly<{ command: string }>): React.JSX.Element {
  const [result, setResult] = useState<Readonly<{ command: string; text: string }>>();
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(command);
      setResult({ command, text: "Copied" });
    } catch (error: unknown) {
      console.error("Copying the update command failed", error);
      setResult({ command, text: "Copy failed" });
    }
  };
  return (
    <button type="button" className="button-quiet pointer-coarse:min-h-[44px]" onClick={() => void copy()}>
      {result?.command === command ? result.text : "Copy update command"}
    </button>
  );
}

function RunUpdate({ nodeId }: Readonly<{ nodeId: string }>): React.JSX.Element {
  const client = useMachineUpdateClient();
  const view = useMachineUpdateView();
  const open = useUpdatePanel((state) => state.open);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string>();
  const run = view?.runs.find((candidate) => candidate.nodeId === nodeId);
  const start = async (): Promise<void> => {
    setStarting(true);
    setProblem(undefined);
    const ended = run !== undefined && machineUpdateOutcome(run) !== "unfinished" ? run.id : undefined;
    const started = await client?.run(nodeId, ended) ?? "Not sent";
    setStarting(false);
    if (typeof started === "string") setProblem(started);
    else open(started.id);
  };
  return (
    <>
      <button type="button" className="button-quiet pointer-coarse:min-h-[44px]" disabled={starting || view?.connected !== true}
        onClick={() => void start()}>
        {starting ? "Starting" : "Update"}
      </button>
      {problem === undefined ? null : <span role="alert">{problem}</span>}
    </>
  );
}

/** The host has no update button yet, so its row only says what stands. */
function HostUpdate({ update }: Readonly<{ update: NonNullable<UpdatableMachine["hostUpdate"]> }>): React.JSX.Element {
  const { build, updateFirst, unchecked } = update;
  return (
    <span className="text-step--1 text-ink-2" title={unchecked === undefined ? undefined : `${unchecked.join(", ")} not checked`}>
      {updateFirst === undefined ? `Update available ${build.slice(0, 7)}` : `Update ${updateFirst.join(", ")} first`}
    </span>
  );
}

/** Update, or the command to copy for a machine that cannot open a terminal. `withCommand` shows both. */
export function UpdateCairn({ machine, withCommand = false }: Readonly<{ machine: UpdatableMachine; withCommand?: boolean }>): React.JSX.Element | null {
  const client = useMachineUpdateClient();
  const run = useMachineUpdateView()?.runs.find(({ nodeId }) => nodeId === machine.machine);
  const offer = updateOffer(machine, run);
  if (machine.hostUpdate !== undefined) return <HostUpdate update={machine.hostUpdate} />;
  if (offer === undefined || machine.machine === undefined || machine.updateCommand === undefined) return null;
  const canRun = offer === "run" && client !== undefined;
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      {canRun ? <RunUpdate key={machine.machine} nodeId={machine.machine} /> : null}
      {canRun && !withCommand ? null : <CopyUpdateCommand command={machine.updateCommand} />}
    </span>
  );
}
