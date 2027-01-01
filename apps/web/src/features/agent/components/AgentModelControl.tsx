import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { modelSwitchCommand } from "@cairn/contract";
import type { CommandActions } from "../commandRun.ts";
import { CommandReason } from "./AgentCommandControls.tsx";

type ModelState =
  | { kind: "changing"; picked: string; previous: string | undefined; sawUnconfirmed: boolean; sending: boolean }
  | { kind: "notice"; notice: string };

/** Picks another model for this session. Key it by the agent's session, so nothing carries over. */
export function AgentModelControl({ offer, reason, model, modelSource, noticeTarget }: {
  /** Absent where no switch is offered; a notice already said outlasts that. */
  offer: Readonly<{ send: CommandActions["send"]; models: readonly string[] }> | undefined;
  reason: string | undefined;
  model: string | undefined;
  modelSource: "live" | "at-start" | "unconfirmed" | undefined;
  noticeTarget: HTMLElement | null;
}): React.JSX.Element | null {
  const [state, setState] = useState<ModelState | null>(null);

  useEffect(() => {
    setState((current) => {
      if (current?.kind !== "changing") return current;
      if (modelSource === "unconfirmed") return current.sawUnconfirmed === true ? current : { ...current, sawUnconfirmed: true };
      if (modelSource === "live" && (current.sawUnconfirmed === true || (model !== undefined && model !== current.previous))) return null;
      return current;
    });
  }, [model, modelSource]);

  const pick = (model: string): void => {
    if (offer === undefined) return;
    setState({ kind: "changing", picked: model, previous: currentModel, sawUnconfirmed: false, sending: true });
    void offer.send(modelSwitchCommand(model)).then((reply) => {
      if (reply.outcome === "delivered") setState((current) => current?.kind !== "changing" ? current : { ...current, sending: false });
      else if (reply.outcome === "menu-open") setState({ kind: "notice", notice: "A menu is open on the agent" });
      else setState({ kind: "notice", notice: reply.outcome === "refused" ? reply.reason : "Model change unknown" });
    });
  };

  if (offer === undefined && state === null) return null;
  const currentModel = model;
  const shown = state?.kind === "changing" ? state.picked : currentModel ?? "";
  const offReason = reason ?? (offer === undefined || offer.models.length === 0 ? "Feature unavailable"
    : state?.kind === "changing" && state.sending ? "Changing model" : undefined);
  const notice = state?.kind === "changing" ? "Changing model" : state?.notice;
  return (
    <div className="ms-1 flex shrink-0 items-center gap-1 in-data-[agent-header-compact]:hidden">
      <div className="relative"><select aria-label="Model" aria-description={offReason} title={offReason} className="border border-border-strong bg-bg px-2 py-1 text-ink disabled:opacity-50" disabled={offReason !== undefined}
        value={shown} onChange={(event) => pick(event.currentTarget.value)}>
        <option value="" disabled>Model unknown</option>
        {shown !== "" && offer?.models.includes(shown) !== true ? <option value={shown}>{shown}</option> : null}
        {offer?.models.map((model) => <option key={model} value={model}>{model}</option>)}
      </select>
      <CommandReason label="Model" reason={offReason} /></div>
      {noticeTarget === null || notice === undefined ? null : createPortal(
        <span role="status" data-model-state="" data-outcome="" title={notice}>{notice}</span>,
        noticeTarget,
      )}
    </div>
  );
}
