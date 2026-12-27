import { agentKindForPeer, type ServerMessage } from "@cairn/contract";

export function serverMessageForPeer(
  message: ServerMessage,
  operator = false,
  knowsGemini = false,
  liveOperator = operator,
): ServerMessage {
  if (message.type === "agent.feed.status") {
    const visible = { ...message };
    if (!operator) delete visible.corpusApprovalEpoch;
    if (!liveOperator) {
      delete visible.updateCommand;
      delete visible.updateBuild;
      delete visible.updateBlocked;
    }
    return visible;
  }
  if (message.type === "agent.state" && agentKindForPeer(message.agentKind, knowsGemini, undefined) !== message.agentKind) {
    const compatible = { ...message };
    delete compatible.agentKind;
    return compatible;
  }
  return message;
}
