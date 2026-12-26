import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useContext } from "react";

import type { SwitchAct } from "../../../shared/fleet/agent-restarts.ts";
import type { RowSwitch } from "../../../shared/fleet/model.ts";
import { switchLine, switchTooltip } from "../switchWords.ts";
import { askRestarts, AgentRestartsContext, notBackKey } from "./agentRestartsContext.ts";
import { ROW_BUTTON_CLASS } from "./rowButtonClass.ts";

/** One saved switch: its line, then Start and Cancel. A closed one is dismissed by cancelling it. */
export function SavedSwitch({ nodeId, saved, paneGone = false, children }: {
  nodeId: string;
  saved: RowSwitch;
  paneGone?: boolean;
  /** Stands between the line and the buttons while no switch is under way. */
  children?: React.ReactNode;
}): React.JSX.Element | null {
  const request = useContext(AgentRestartsContext);
  const queries = useQueryClient();
  const queryKey = notBackKey(nodeId);
  const action = useMutation({
    mutationFn: async (switchStep: SwitchAct["switchStep"]) => {
      const reply = await askRestarts(request, nodeId, undefined, { switchId: saved.id, switchStep });
      if (reply.refused !== undefined) throw new Error(reply.refused);
      return reply;
    },
    networkMode: "always",
    // The answer is the machine's list after the step; a read that left before it must not overwrite it.
    onSuccess: async (reply) => {
      await queries.cancelQueries({ queryKey, exact: true });
      queries.setQueryData(queryKey, reply);
    },
    // A refusal leaves the list as old as the answer that refused, so it is read again.
    onError: async (cause) => {
      console.error("Acting on a saved switch failed", cause);
      await queries.cancelQueries({ queryKey, exact: true });
      await queries.invalidateQueries({ queryKey, exact: true });
    },
  });
  // From the tap to the answer the row reads as switching, not as still stopped.
  const shown: RowSwitch = action.isPending && action.variables === "start"
    ? { id: saved.id, permissionMode: saved.permissionMode, state: "waiting" } : saved;
  const line = switchLine(shown, paneGone);
  if (line === undefined) return null;
  // A start that has begun cannot be cancelled.
  const starting = action.isPending && action.variables === "start";
  const button = (switchStep: SwitchAct["switchStep"], label: string) => (
    <button className={ROW_BUTTON_CLASS} type="button" disabled={action.isPending || request === undefined}
      onClick={() => action.mutate(switchStep)}>{label}</button>
  );
  return (
    <>
      <span role="status" title={switchTooltip(shown)}>{line}</span>
      {shown.state === "waiting" || shown.state === "starting" ? null : children}
      {shown.state === "stopped" && !paneGone && shown.reason !== "no-home-pane" && button("start", "Start")}
      {!starting && shown.state !== "starting" && shown.state !== "switched" && button("cancel", shown.state === "closed" ? "Dismiss" : "Cancel")}
      {action.isError && (
        <span role="alert" className="ml-2" title={action.error.message}>{action.variables === "start" ? "Not started" : "Not cancelled"}</span>
      )}
    </>
  );
}
