import { useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../../shared/ui/index.ts";
import type { AgentRow } from "../../../shared/fleet/model.ts";
import type { KeyboardDeliveryListener } from "../../keyboard/index.ts";

export type SendEffortKey = (key: "shift-up" | "shift-down", onDelivery: KeyboardDeliveryListener) => boolean;

const VERIFIED_EFFORT_SHORTCUTS: ReadonlyArray<{
  readonly kind: "claude" | "codex";
  readonly model?: string;
}> = [
  { kind: "claude" },
];

export function effortControlsSupported(agent: Pick<AgentRow, "agentKind" | "model">): boolean {
  return VERIFIED_EFFORT_SHORTCUTS.some(({ kind, model }) =>
    agent.agentKind === kind && (model === undefined || agent.model === model));
}

export function effortInputIsSafe(agent: Pick<AgentRow, "assignment" | "liveness" | "questionId" | "background">): boolean {
  return agent.questionId === null && agent.background !== true && (
    (agent.assignment === "waiting" && agent.liveness === "idle")
    || (agent.assignment === "working" && agent.liveness === "live")
  );
}

export function AgentEffortControls({ send, disabled, noticeTarget }: {
  send: SendEffortKey;
  disabled: boolean;
  noticeTarget: HTMLElement | null;
}): React.JSX.Element {
  const [notice, setNotice] = useState<"sending" | Parameters<KeyboardDeliveryListener>[0] | null>(null);
  const change = (key: "shift-up" | "shift-down"): void => {
    setNotice("sending");
    if (!send(key, setNotice)) {
      setNotice("not-sent");
    }
  };

  const noticeText = notice === "sent" ? "Effort change sent"
    : notice === "not-sent" ? "Effort change not sent"
      : notice === "unknown" ? "Effort delivery unknown"
        : "Sending effort change";

  return (
    <div className="ms-1 flex shrink-0 items-center gap-1 in-data-[agent-header-compact]:hidden" role="group" aria-label="Effort">
      <span className="text-step--1">Effort</span>
      <Button aria-label="Lower effort" data-touch-exempt="agent-header" disabled={disabled || notice === "sending"} onClick={() => change("shift-down")} type="button" variant="outline">
        ↓
      </Button>
      <Button aria-label="Raise effort" data-touch-exempt="agent-header" disabled={disabled || notice === "sending"} onClick={() => change("shift-up")} type="button" variant="outline">
        ↑
      </Button>
      {noticeTarget === null || notice === null ? null : createPortal(
        <span role="status" data-effort-delivery="" data-outcome="" title={noticeText}>{noticeText}</span>,
        noticeTarget,
      )}
    </div>
  );
}
