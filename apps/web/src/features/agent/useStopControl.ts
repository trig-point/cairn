import { useCallback, useEffect } from "react";

import { useKeyboardOutcome, useKeyboardRefusal, type SendTransportContextValue } from "../send/index.ts";
import type { LeaseState } from "../lease/index.ts";
import { NOT_SENT_NOTICE, type KeyboardSessionKey } from "../keyboard/index.ts";
import type { SessionAgentRow } from "../../shared/fleet/model.js";
import { sendKeysForAgent } from "./sendKeysForAgent.ts";

export interface StopControl {
  readonly outcome: ReturnType<typeof useKeyboardOutcome>["lastOutcome"];
  readonly pendingCount: number;
  readonly refusalReason: string | null;
  readonly onStop: () => boolean;
}

interface StopControlTarget {
  readonly agent: SessionAgentRow | null;
  readonly leaseState: LeaseState | undefined;
  readonly keyboardKey?: KeyboardSessionKey;
  readonly keyboardEnabled?: boolean;
  readonly guardedStopAvailable?: boolean;
}

type StopSendTarget = Readonly<{
  agent: Pick<SessionAgentRow, "machine" | "sessionId" | "occurrenceId" | "feed" | "agentKind"> | null;
  leaseState: LeaseState | undefined;
  guardedStopAvailable?: boolean | undefined;
}>;

export function stopAgent(
  target: StopSendTarget,
  sendTransport: SendTransportContextValue,
  key: KeyboardSessionKey | null,
): boolean {
  const { agent, leaseState } = target;
  const sent = agent !== null && leaseState !== undefined && (usesGuardedStop(agent.agentKind)
    ? target.guardedStopAvailable === true
      && sendKeysForAgent(agent, agent.feed, leaseState, sendTransport, "\u001b", "user", undefined, "stop")
    : sendKeysForAgent(agent, agent.feed, leaseState, sendTransport, "\u0003"));
  if (!sent && key !== null) {
    sendTransport.keyboardStore.markInputDropped(key, NOT_SENT_NOTICE);
  }
  return sent;
}

export function usesGuardedStop(kind: SessionAgentRow["agentKind"]): boolean {
  return kind === "claude" || kind === "codex";
}

export function useStopControl(
  target: StopControlTarget,
  sendTransport: SendTransportContextValue,
): StopControl {
  const sessionKey = target.agent === null
    ? null
    : { nodeId: target.agent.machine, sessionId: target.agent.sessionId };
  const key = target.keyboardEnabled === false
    ? null
    : target.keyboardKey ?? sessionKey;
  const { lastOutcome: outcome, pendingCount } = useKeyboardOutcome(key);
  const refusalReason = useKeyboardRefusal(key);
  const { agent, leaseState, guardedStopAvailable } = target;
  const occurrenceId = agent?.occurrenceId;
  const nodeId = agent?.machine;
  const sessionId = agent?.sessionId;
  const { keyboardStore } = sendTransport;
  useEffect(() => {
    if (nodeId !== undefined && sessionId !== undefined && occurrenceId !== undefined) {
      keyboardStore.forgetEarlierStops({ nodeId, sessionId }, occurrenceId);
    }
  }, [keyboardStore, nodeId, sessionId, occurrenceId]);
  const onStop = useCallback(
    (): boolean => stopAgent({ agent, leaseState, guardedStopAvailable }, sendTransport, key),
    [agent, guardedStopAvailable, key, leaseState, sendTransport],
  );

  return { outcome, pendingCount, refusalReason, onStop };
}
