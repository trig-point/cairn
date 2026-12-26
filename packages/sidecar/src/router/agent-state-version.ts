import { agentKindForPeer, type ServerMessage } from "@cairn/contract";

export function serverMessageForPeer(
  message: ServerMessage,
  operator = false,
  knowsGemini = false,
): ServerMessage {
  if (message.type === "agent.feed.status" && !operator && (message.corpusApprovalEpoch !== undefined || message.updateCommand !== undefined)) {
    const withoutOperatorFields = { ...message };
    delete withoutOperatorFields.corpusApprovalEpoch;
    delete withoutOperatorFields.updateCommand;
    return withoutOperatorFields;
  }
  if (message.type === "agent.state" && agentKindForPeer(message.agentKind, knowsGemini, undefined) !== message.agentKind) {
    const compatible = { ...message };
    delete compatible.agentKind;
    return compatible;
  }
  return message;
}
