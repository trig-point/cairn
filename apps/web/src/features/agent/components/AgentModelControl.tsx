import { useState } from "react";
import { createPortal } from "react-dom";

import { modelSwitchCommand } from "@cairn/contract";
import type { CommandActions } from "../commandRun.ts";

/** Picks another model for this session. Key it by the agent's session, so nothing carries over. */
export function AgentModelControl({ offer, disabled, noticeTarget }: {
  /** Absent where no switch is offered; a notice already said outlasts that. */
  offer: Readonly<{ send: CommandActions["send"]; models: readonly string[] }> | undefined;
  disabled: boolean;
  noticeTarget: HTMLElement | null;
}): React.JSX.Element | null {
  const [state, setState] = useState<{ notice: string; running: boolean } | null>(null);

  const pick = (model: string): void => {
    if (offer === undefined) return;
    setState({ notice: "Changing model", running: true });
    void offer.send(modelSwitchCommand(model)).then((reply) => {
      // The header's own reading says "changing" from here, so a delivered switch needs no notice.
      if (reply.outcome === "delivered") setState(null);
      else if (reply.outcome === "menu-open") setState({ notice: "A menu is open on the agent", running: false });
      else setState({ notice: reply.outcome === "refused" ? reply.reason : "Model change unknown", running: false });
    });
  };

  if (offer === undefined && state === null) return null;
  return (
    <div className="ms-1 flex shrink-0 items-center gap-1 in-data-[agent-header-compact]:hidden">
      <select aria-label="Model" className="border border-border-strong bg-bg px-2 py-1 text-ink" disabled={disabled || offer === undefined || state?.running === true}
        value="" onChange={(event) => pick(event.currentTarget.value)}>
        <option value="" disabled>Model</option>
        {offer?.models.map((model) => <option key={model} value={model}>{model}</option>)}
      </select>
      {noticeTarget === null || state === null ? null : createPortal(
        <span role="status" data-model-state="" data-outcome="" title={state.notice}>{state.notice}</span>,
        noticeTarget,
      )}
    </div>
  );
}
