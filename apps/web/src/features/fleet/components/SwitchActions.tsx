import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useContext, useState } from "react";

import type { SwitchAct } from "../../../shared/fleet/agent-restarts.ts";
import type { RowSwitch } from "../../../shared/fleet/model.ts";
import { switchReading, switchTooltip, type SwitchStartEvent, type SwitchStartState } from "../switchWords.ts";
import { AgentRestartsContext, notBackKey } from "./agentRestartsContext.ts";
import { ROW_BUTTON_CLASS } from "./rowButtonClass.ts";

const stateOf = ({ state, reason, detail }: RowSwitch): string => JSON.stringify([state, reason, detail]);

type Failure = Readonly<{ words: "Not started" | "Not cancelled" | "Not confirmed"; title: string; states: readonly string[] }>;

/** One saved switch: its line, then Start and Cancel. A closed one is dismissed by cancelling it. */
export function SavedSwitch({ nodeId, saved, paneGone = false, running = false, children, startState, onStartStateChange }: {
  nodeId: string;
  saved: RowSwitch;
  paneGone?: boolean;
  /** An agent is on the row. */
  running?: boolean;
  /** Stands between the line and the buttons while no switch is under way. */
  children?: React.ReactNode;
  startState?: SwitchStartState | undefined;
  onStartStateChange?: ((event: SwitchStartEvent) => void) | undefined;
}): React.JSX.Element | null {
  const request = useContext(AgentRestartsContext);
  const queries = useQueryClient();
  const queryKey = notBackKey(nodeId);
  const [failure, setFailure] = useState<Failure>();
  const failed = (switchStep: SwitchAct["switchStep"], refused: boolean, title: string, after: RowSwitch) => setFailure({
    words: !refused ? "Not confirmed" : switchStep === "start" ? "Not started" : "Not cancelled",
    title, states: [stateOf(saved), stateOf(after)],
  });
  const readAgain = async () => {
    await queries.cancelQueries({ queryKey, exact: true });
    await queries.invalidateQueries({ queryKey, exact: true });
  };
  const action = useMutation({
    mutationFn: async ({ switchStep, next }: Readonly<{ switchStep: SwitchAct["switchStep"]; next?: "to" | "from" | undefined }>) => {
      if (request === undefined) throw new Error("Not connected");
      const act: SwitchAct = switchStep === "start"
        ? { switchId: saved.id, switchStep, ...(next === undefined ? {} : { next }) }
        : { switchId: saved.id, switchStep };
      return await request(nodeId, undefined, act);
    },
    networkMode: "always",
    onMutate: ({ switchStep }) => {
      setFailure(undefined);
      if (switchStep === "start") onStartStateChange?.({ kind: "starting", switchId: saved.id });
    },
    onSuccess: async (reply, { switchStep }) => {
      const after = reply.entries?.find((entry) => entry.switch?.id === saved.id)?.switch ?? saved;
      if (reply.refused !== undefined) failed(switchStep, true, reply.refused, after);
      else if (reply.unconfirmed === true) failed(switchStep, false, reply.reason ?? "no answer", after);
      // A machine that sent no list leaves the old one, which is read again.
      if (reply.state === "no-answer") return await readAgain();
      // The answer is the machine's list after the step; a read that left before it must not overwrite it.
      await queries.cancelQueries({ queryKey, exact: true });
      queries.setQueryData(queryKey, reply);
    },
    onError: async (cause, { switchStep }) => {
      console.error("Acting on a saved switch failed", cause);
      failed(switchStep, false, cause.message, saved);
      await readAgain();
    },
    onSettled: (_reply, _error, { switchStep }) => {
      if (switchStep === "start") onStartStateChange?.({ kind: "settled", switchId: saved.id });
    },
  });
  // From the tap to the answer the row reads as switching, not as still stopped.
  const starting = startState === undefined ? action.isPending && action.variables?.switchStep === "start"
    : startState.kind === "starting" && startState.switchId === saved.id;
  const shown: RowSwitch = starting
    ? { id: saved.id, permissionMode: saved.permissionMode, state: "waiting",
      ...(saved.forRole === undefined ? {} : { forRole: saved.forRole }),
      ...(saved.codexSpeed === undefined ? {} : { codexSpeed: saved.codexSpeed }),
      ...(saved.launch === undefined ? {} : { launch: saved.launch }) } : saved;
  const reading = switchReading(shown, { running, paneGone });
  if (reading === undefined) return null;
  const button = (switchStep: SwitchAct["switchStep"], label: string, next?: "to" | "from") => (
    <button className={ROW_BUTTON_CLASS} type="button" disabled={action.isPending || request === undefined}
      onClick={() => action.mutate({ switchStep, next })}>{label}</button>
  );
  return (
    <>
      <span role="status" title={switchTooltip(shown)}>{reading.line}</span>
      {shown.state === "waiting" || shown.state === "starting" ? null : children}
      {reading.start && button("start", "Start", saved.launch === undefined ? undefined : "to")}
      {reading.start && saved.launch?.from !== undefined && button("start", `Start with ${saved.launch.from.model}`, "from")}
      {!starting && shown.state !== "starting" && shown.state !== "switched" && button("cancel", shown.state === "closed" ? "Dismiss" : "Cancel")}
      {failure?.states.includes(stateOf(saved)) === true && (
        <span role="alert" className="ml-2" title={failure.title}>{failure.words}</span>
      )}
    </>
  );
}
