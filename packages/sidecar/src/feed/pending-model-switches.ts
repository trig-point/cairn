import { modelReadMatches, type AgentStateMessage, type SupportedAgentKind } from "@cairn/contract";

/** Models picked from the page that no answer has reported yet. */
export class PendingModelSwitches {
  readonly #targets = new Map<string, Readonly<{ kind: SupportedAgentKind; model: string }>>();

  public switched(nodeId: string, sessionId: string, kind: SupportedAgentKind, model: string): void {
    this.#targets.set(`${nodeId}\n${sessionId}`, { kind, model });
  }

  public applyFrame<Frame extends Readonly<{ message?: AgentStateMessage | undefined; screenMessage?: AgentStateMessage | undefined }>>(frame: Frame): Frame {
    const { message, screenMessage } = frame;
    return {
      ...frame,
      message: message && this.apply(message),
      screenMessage: screenMessage && this.apply(screenMessage),
    };
  }

  /** The message as it may be published: the old model reads as changing, never as the new one. */
  public apply(message: AgentStateMessage): AgentStateMessage {
    const key = `${message.nodeId}\n${message.sessionId ?? ""}`;
    const target = this.#targets.get(key);
    const shown = message.modelObservation;
    if (target === undefined || shown === undefined) return message;
    if (shown.source === "live" && modelReadMatches(target.kind, shown.value, target.model)) {
      this.#targets.delete(key);
      return message;
    }
    return { ...message, modelObservation: { ...shown, source: "unconfirmed" } };
  }
}
