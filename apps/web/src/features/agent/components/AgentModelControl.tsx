import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { MODEL_SWITCH_NOTICES, modelMenuName, modelSwitchCommand, type SupportedAgentKind } from "@cairn/contract";
import type { CommandActions } from "../commandRun.ts";
import type { AgentRow } from "../../../shared/fleet/model.ts";
import { CommandReason } from "./AgentCommandControls.tsx";

type ModelState =
  | { kind: "changing"; picked: string; previous: string | undefined; sawUnconfirmed: boolean; sending: boolean; worked: boolean; warning: string | null }
  | { kind: "notice"; notice: string };

const changingModel = "Changing model";

function modelResult(kind: SupportedAgentKind | undefined, picked: string, reported: string | undefined): ModelState | null {
  if (reported === undefined || reported === picked) return null;
  const wanted = kind === undefined ? undefined : modelMenuName(kind, picked);
  const actual = kind === undefined ? undefined : modelMenuName(kind, reported);
  if (wanted !== undefined && actual !== undefined && wanted.name === actual.name
    && (wanted.version === undefined || wanted.version === actual.version)) return null;
  return { kind: "notice", notice: "Model not changed" };
}

/** Picks another model for this session. Key it by the agent's session, so nothing carries over. */
export function AgentModelControl({ offer, reason, model, modelSource, agent, noticeTarget }: {
  /** Absent where no switch is offered; a notice already said outlasts that. */
  offer: Readonly<{ send: CommandActions["send"]; models: readonly string[] }> | undefined;
  reason: string | undefined;
  model: string | undefined;
  modelSource: "live" | "at-start" | "unconfirmed" | undefined;
  agent: Pick<AgentRow, "agentKind" | "assignment" | "liveness" | "questionId" | "background" | "feed">;
  noticeTarget: HTMLElement | null;
}): React.JSX.Element | null {
  const [state, setState] = useState<ModelState | null>(null);
  const latestAgent = useRef(agent);
  latestAgent.current = agent;

  useEffect(() => {
    setState((current) => {
      if (current?.kind !== "changing") return current;
      if (modelSource === "unconfirmed") return current.sawUnconfirmed === true ? current : { ...current, sawUnconfirmed: true };
      if (modelSource === "live" && (current.sawUnconfirmed === true || (model !== undefined && model !== current.previous))) {
        return modelResult(agent.agentKind, current.picked, model);
      }
      return current;
    });
  }, [model, modelSource, agent.agentKind]);

  const { assignment, liveness, background, feed, questionId, agentKind } = agent;
  useEffect(() => {
    setState((current) => {
      if (current?.kind !== "changing" || current.sending) return current;
      if (feed === "live" && assignment === "working" && background !== true) {
        return current.worked ? current : { ...current, worked: true };
      }
      if (current.worked && modelSource === "live" && feed === "live" && assignment === "waiting" && liveness === "idle" && questionId === null && background !== true) {
        return modelResult(agentKind, current.picked, model);
      }
      return current;
    });
  }, [assignment, liveness, background, feed, questionId, agentKind, model, modelSource]);

  const pick = (model: string): void => {
    if (offer === undefined) return;
    setState({ kind: "changing", picked: model, previous: currentModel, sawUnconfirmed: modelSource === "unconfirmed", sending: true, worked: false, warning: null });
    void offer.send(modelSwitchCommand(model)).then((reply) => {
      const switched = reply.outcome === "delivered" || (reply.outcome === "refused"
        && (reply.reason === MODEL_SWITCH_NOTICES["default-changed"] || reply.reason === MODEL_SWITCH_NOTICES["default-unchecked"]));
      if (switched) setState((current) => current?.kind !== "changing" ? current : { ...current, sending: false,
        warning: reply.outcome === "refused" ? reply.reason : null,
        worked: latestAgent.current.feed === "live" && latestAgent.current.assignment === "working" && latestAgent.current.background !== true });
      else if (reply.outcome === "menu-open") setState({ kind: "notice", notice: "A menu is open on the agent" });
      else setState({ kind: "notice", notice: reply.outcome === "refused" ? reply.reason : "Model change unknown" });
    });
  };

  if (offer === undefined && state === null) return noticeTarget === null || modelSource !== "unconfirmed" ? null : createPortal(
    <span role="status" data-model-state="" data-outcome="" title={changingModel}>{changingModel}</span>, noticeTarget);
  const currentModel = model;
  const shown = state?.kind === "changing" ? state.picked : currentModel ?? "";
  const offReason = reason ?? (offer === undefined || offer.models.length === 0 ? "Feature unavailable"
    : state?.kind === "changing" && state.sending ? changingModel : undefined);
  const notice = state?.kind === "changing" || (state === null && modelSource === "unconfirmed") ? changingModel : state?.notice;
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
      {noticeTarget === null || state?.kind !== "changing" || state.warning === null ? null : createPortal(
        <span role="status" data-model-state="" data-outcome="" title={state.warning}>{state.warning}</span>, noticeTarget,
      )}
    </div>
  );
}
