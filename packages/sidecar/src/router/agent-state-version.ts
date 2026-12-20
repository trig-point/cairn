import { agentKindForPeer, type ServerMessage } from "@cairn/contract";

export function serverMessageForPeer(
  message: ServerMessage,
  operator = false,
  knowsGemini = false,
): ServerMessage {
  if (message.type === "agent.feed.status" && message.corpusApprovalEpoch !== undefined && !operator) {
    const withoutApproval = { ...message };
    delete withoutApproval.corpusApprovalEpoch;
    return withoutApproval;
  }
  if (message.type === "agent.state" && agentKindForPeer(message.agentKind, knowsGemini, undefined) !== message.agentKind) {
    const compatible = { ...message };
    delete compatible.agentKind;
    return compatible;
  }
  return message;
}
