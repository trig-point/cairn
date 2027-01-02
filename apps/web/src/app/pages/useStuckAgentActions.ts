import { useCallback, useEffect, useMemo } from "react";

import {
  occurrenceLeaseKey,
  useLeaseStates,
  useResumeSettling,
} from "../../features/lease/index.ts";
import {
  startingKillState,
  withResumeSettling,
  type StartingKillState,
} from "../../features/agent/index.ts";
import {
  forgetRecordForOccurrence,
  machineOffersForget,
  renderedForgetState,
  useForgetRecord,
  useForgetTransport,
  type RenderedForgetState,
} from "../../features/forget/index.ts";
import type { ActPhase } from "../../shared/fleet/display.ts";
import type { AgentRow, MachineFeed } from "../../shared/fleet/model.js";
import { forgetStuckAgent } from "./agentSend.ts";
import { useKillConfirmation, type KillConfirmationControl } from "./useKillConfirmation.ts";

export interface StuckAgentActions {
  readonly kill: StartingKillState;
  readonly onKill: () => void;
  readonly forget: RenderedForgetState;
  readonly onForget: () => void;
  /** The agent screen's normal Kill (request, confirm, cancel) for a ready agent with no session. */
  readonly normalKill: KillConfirmationControl;
}

/**
 * Kill and Forget for a stuck agent, shared so every surface sends the same messages. The host
 * takes a kill only under the agent's session when it has one, else under its occurrence.
 */
export function useStuckAgentActions(
  agent: AgentRow | undefined,
  nodeId: string,
  machineFeed: MachineFeed | undefined,
  phase: ActPhase = "live",
): StuckAgentActions {
  const occurrenceId = agent?.occurrenceId;
  const sessionId = agent?.sessionId ?? null;
  const leaseKey = useMemo(
    () => (sessionId === null ? occurrenceLeaseKey(nodeId, occurrenceId ?? "", agent?.id) : { nodeId, sessionId }),
    [agent?.id, nodeId, occurrenceId, sessionId],
  );
  const leaseQueries = useLeaseStates(occurrenceId === undefined ? [] : [leaseKey]);
  const resumeSettling = useResumeSettling();
  const rawLeaseState = leaseQueries[0]?.data;
  const leaseState = rawLeaseState === undefined
    ? undefined
    : withResumeSettling(rawLeaseState, resumeSettling);

  const forgetTransport = useForgetTransport();
  // Keyed by the agent id so the result can still be read once the row departs.
  const forgetRecord = useForgetRecord(agent?.id ?? "");
  const forget = renderedForgetState(
    forgetRecordForOccurrence(forgetRecord, occurrenceId),
    machineOffersForget(machineFeed),
  );
  const onForget = useCallback((): void => {
    if (phase === "live") forgetStuckAgent(agent, nodeId, forget.canForget, forgetTransport);
  }, [agent, forget.canForget, forgetTransport, nodeId, phase]);

  const killTarget = useMemo(
    () => (agent === undefined || agent.occurrenceId === undefined
      ? null
      : {
          nodeId,
          sessionId: leaseKey.sessionId,
          agentId: agent.id,
          occurrenceId: agent.occurrenceId,
          paneId: agent.paneId,
        }),
    [agent, leaseKey.sessionId, nodeId],
  );
  const normalKill = useKillConfirmation(killTarget, occurrenceId === undefined ? null : leaseKey, leaseState);
  const killRecord = normalKill.record;
  const kill = startingKillState(
    killRecord,
    occurrenceId,
    agent?.feed === "live",
    leaseState?.kind === "yours",
  );
  const { requestAndConfirm } = normalKill;
  const onKill = useCallback((): void => {
    if (phase === "live" && kill.canKill) {
      requestAndConfirm();
    }
  }, [kill.canKill, phase, requestAndConfirm]);

  // The screen shows plain words, so the typed refusal lives here.
  const refusalCode = killRecord?.status === "failed" ? killRecord.errorCode : undefined;
  const refusalMessage = killRecord?.status === "failed" ? killRecord.errorMessage : undefined;
  useEffect(() => {
    if (refusalCode !== undefined || refusalMessage !== undefined) {
      console.warn(`kill of ${occurrenceId ?? "unknown"} refused`, refusalCode, refusalMessage);
    }
  }, [occurrenceId, refusalCode, refusalMessage]);

  return { kill, onKill, forget, onForget, normalKill };
}
