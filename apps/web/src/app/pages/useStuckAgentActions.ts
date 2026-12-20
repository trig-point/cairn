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
 * Kill and Forget for a starting agent with no session, shared by the agent page and the rail so
 * both send the same messages and read the same records. Kill runs under the row's own
 * occurrence lease, claiming it first when this browser does not hold it.
 */
export function useStuckAgentActions(
  agent: AgentRow | undefined,
  nodeId: string,
  machineFeed: MachineFeed | undefined,
): StuckAgentActions {
  const occurrenceId = agent?.occurrenceId;
  const leaseKey = useMemo(
    () => occurrenceLeaseKey(nodeId, occurrenceId ?? "", agent?.id),
    [agent?.id, nodeId, occurrenceId],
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
    forgetStuckAgent(agent, nodeId, forget.canForget, forgetTransport);
  }, [agent, forget.canForget, forgetTransport, nodeId]);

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
    if (kill.canKill) {
      requestAndConfirm();
    }
  }, [kill.canKill, requestAndConfirm]);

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
