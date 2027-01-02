import { renderedKillState } from "../../features/kill/index.ts";
import {
  startingKillState,
  type AgentSurfaceKillProps,
  type AgentSurfaceProps,
  type KillEvidence,
  type KillState,
} from "../../features/agent/index.ts";
import type { LeaseState } from "../../features/lease/index.ts";
import type { AgentRow } from "../../shared/fleet/model.js";
import { NOT_CONNECTED_NOTICE } from "../../features/keyboard/index.ts";
import { senderForPhase, type ActPhase } from "../../shared/fleet/display.ts";
import { killEvidenceForAgent } from "./agentSend.ts";
import type { KillConfirmationControl } from "./useKillConfirmation.ts";

type KillSurfaceProps = AgentSurfaceKillProps
  & Pick<AgentSurfaceProps, "killStatus" | "onKillRequest" | "onKillConfirm" | "onKillCancel">;

function killSurfaceState(killState: KillState, killEvidence: KillEvidence): AgentSurfaceKillProps {
  switch (killState) {
    case "confirming":
      return { killState, killEvidence };
    case "ending":
      return { killState, killEvidence };
    case "did-not-take":
      return { killState, killEvidence };
    case "departed":
      // The row can outlive its departure by a frame; the kill has ended, so Kill is not offered again.
      return { killState: "ending", killEvidence };
    case "idle":
      return { killState: "idle" };
  }
}

/**
 * What the agent screen's Kill shows for one surface's confirmation. Only this surface's own open
 * confirmation renders the confirm dialog; a confirmed claim in flight, another surface's
 * confirmation, or a refusal shows as a plain-words status instead.
 */
export function killSurfaceForConfirmation(
  control: KillConfirmationControl,
  agent: Pick<AgentRow, "feed" | "occurrenceId" | "quietSeconds" | "asOf" | "quietSecondsUnavailableReason" | "parentId">,
  leaseState: LeaseState,
  phase: ActPhase,
): KillSurfaceProps {
  const { record } = control;
  const feedIsLive = agent.feed === "live";
  const killEvidence = killEvidenceForAgent(agent, record);
  const handlers = {
    onKillRequest: control.request,
    onKillConfirm: senderForPhase(phase, () => control.confirm, () => undefined),
    onKillCancel: control.cancel,
  };
  if (control.owned === "open") {
    return { ...handlers, killState: "confirming", killEvidence, killStatus: phase === "live" ? null : { notice: NOT_CONNECTED_NOTICE, busy: false } };
  }
  const reading = startingKillState(record, agent.occurrenceId, feedIsLive, leaseState.kind === "yours");
  const killStatus = (record?.status === "confirming" || record?.status === "failed") && reading.notice !== null
    ? { notice: reading.notice, busy: record.status === "confirming" }
    : null;
  const rendered = renderedKillState(record, feedIsLive);
  return {
    ...handlers,
    ...killSurfaceState(rendered === "confirming" ? "idle" : rendered, killEvidence),
    killStatus,
  };
}
