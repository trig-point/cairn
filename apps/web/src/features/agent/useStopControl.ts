import { useCallback } from "react";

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
}

type StopSendTarget = Readonly<{
  agent: Pick<SessionAgentRow, "machine" | "sessionId" | "occurrenceId" | "feed"> | null;
  leaseState: LeaseState | undefined;
}>;

/** Sends Ctrl+C to the agent; a Stop the page cannot send shows Not sent under key. */
export function stopAgent(
  target: StopSendTarget,
  sendTransport: SendTransportContextValue,
  key: KeyboardSessionKey | null,
): boolean {
  const sent = target.agent !== null
    && target.leaseState !== undefined
    && sendKeysForAgent(target.agent, target.agent.feed, target.leaseState, sendTransport, "\u0003");
  if (!sent && key !== null) {
    sendTransport.keyboardStore.markInputDropped(key, NOT_SENT_NOTICE);
  }
  return sent;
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
  const onStop = useCallback(
    (): boolean => stopAgent({ agent: target.agent, leaseState: target.leaseState }, sendTransport, key),
    [key, sendTransport, target.agent, target.leaseState],
  );

  return { outcome, pendingCount, refusalReason, onStop };
}
