import { useMemo, useState } from "react";
import type { OperatorAsk } from "@cairn/contract";
import { applyFeeds, dropUnreachable, useFleetSnapshot } from "../../features/fleet/index.ts";
import { AgentActionConfirmation } from "../../shared/components/AgentActionConfirmation.tsx";
import type { AgentRow } from "../../shared/fleet/model.js";
import { Button } from "../../shared/ui/button.tsx";
import { useStuckAgentActions } from "./useStuckAgentActions.ts";

function StopRow({ row }: { row: AgentRow }): React.JSX.Element {
  const { kill, onKill } = useStuckAgentActions(row, row.machine, undefined);
  const [confirming, setConfirming] = useState(false);
  return <>
    {confirming ? <AgentActionConfirmation title="Stop the lane?" label="Stop confirmation" confirmText="Stop"
      onCancel={() => setConfirming(false)}
      onConfirm={!kill.canKill ? undefined : () => { setConfirming(false); onKill(); }} />
      : <Button variant="outline" disabled={!kill.canKill} onClick={() => setConfirming(true)}>
        {kill.busy ? "Stopping..." : "Stop the lane"}
      </Button>}
    {kill.notice !== null && <span role="status">{kill.notice}</span>}
  </>;
}

export function AskStopLane({ startup }: { startup: NonNullable<OperatorAsk["startup"]> }): React.JSX.Element | null {
  const fleet = useFleetSnapshot().data;
  const snapshot = useMemo(() => fleet === undefined ? undefined : dropUnreachable(applyFeeds(fleet)), [fleet]);
  // An agent ID can be reused, so a kill needs the row of the occurrence the ask was posted for.
  const row = snapshot?.agents.find(agent => agent.machine === startup.nodeId && agent.id === startup.agentId
    && agent.occurrenceId === startup.occurrenceId);
  return row === undefined ? null : <StopRow key={startup.occurrenceId} row={row} />;
}
