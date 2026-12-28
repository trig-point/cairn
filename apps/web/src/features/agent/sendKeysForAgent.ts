import { inputEpoch, type LeaseState } from "../lease/index.ts";
import type { KeyboardDeliveryListener } from "../keyboard/index.ts";
import type { SendTransportContextValue, TerminalDataSource } from "../send/index.ts";
import type { SessionAgentRow } from "../../shared/fleet/model.js";
import { canSendToAgent } from "./surfaceState.ts";

export function sendKeysForAgent(
  agent: Pick<SessionAgentRow, "machine" | "sessionId" | "occurrenceId">,
  feedState: SessionAgentRow["feed"],
  leaseState: LeaseState,
  sendTransport: SendTransportContextValue,
  data: string,
  source: TerminalDataSource = "user",
  onHeldDelivery?: KeyboardDeliveryListener,
  purpose?: "stop",
): boolean {
  const key = {
    nodeId: agent.machine,
    sessionId: agent.sessionId,
    ...(agent.occurrenceId === undefined ? {} : { targetOccurrenceId: agent.occurrenceId }),
  };
  if (source === "reply") {
    return canSendToAgent(feedState, leaseState) && sendTransport.sendTerminalReply?.(key, leaseState.epoch, data) === true;
  }
  const canTakeOver = onHeldDelivery === undefined && sendTransport.takeoverAvailable?.() === true;
  if (!canSendToAgent(feedState, leaseState, canTakeOver)) {
    return false;
  }
  return sendTransport.sendKeys(key, inputEpoch(leaseState), data, onHeldDelivery, purpose);
}
