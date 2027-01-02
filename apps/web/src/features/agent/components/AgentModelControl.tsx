import { useEffect, useReducer, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { modelSwitchCommand } from "@cairn/contract";
import type { AgentRow } from "../../../shared/fleet/model.ts";
import { isOpenSwitch, showsSwitch, SwitchNote } from "../../fleet/index.ts";
import { restartSubjectOf, useAgentRestart } from "../../restart/index.ts";
import { NOT_CONNECTED_NOTICE } from "../../keyboard/index.ts";
import { splitGeminiModelPair, type CommandActions } from "../commandRun.ts";
import { CommandReason } from "./AgentCommandControls.tsx";
import { modelChangeReducer, reportedModel } from "./modelChange.ts";

export type ModelSwitchOffer =
  | Readonly<{ send: CommandActions["send"]; models: readonly string[] }>
  | Readonly<{ way: "restart"; models: readonly string[]; routeUnavailable?: string }>;

/** Picks another model for this session. Key it by the agent's session, so nothing carries over. */
export function AgentModelControl({ offer, reason, model, modelSource, agent, noticeTarget, sendHeld = false }: {
  /** Absent where no switch is offered; a run and its notice outlast that. */
  offer: ModelSwitchOffer | undefined;
  reason: string | undefined;
  model: string | undefined;
  modelSource: AgentRow["modelSource"];
  agent: Pick<AgentRow, "agentKind" | "assignment" | "liveness" | "questionId" | "background" | "feed"> & Partial<AgentRow>;
  noticeTarget: HTMLElement | null;
  sendHeld?: boolean;
}): React.JSX.Element | null {
  if (offer !== undefined && "way" in offer) {
    return <GeminiModelControl offer={offer} reason={reason} model={model} modelSource={modelSource}
      agent={agent as AgentRow} noticeTarget={noticeTarget} sendHeld={sendHeld === true} />;
  }
  return <MenuModelControl offer={offer} reason={reason} model={model} modelSource={modelSource}
    agent={agent} noticeTarget={noticeTarget} />;
}

function shownGeminiModel(model: string | undefined, agent: AgentRow, models: readonly string[]): string {
  const base = reportedModel(model) ?? agent.agentSwitch?.launch?.from?.model;
  const effort = reportedModel(model) !== undefined ? reportedModel(agent.effort) : agent.agentSwitch?.launch?.from?.effort ?? undefined;
  return base !== undefined && effort !== undefined && models.includes(`${base}-${effort}`) ? `${base}-${effort}` : base ?? "";
}

function geminiNoticeState(agent: AgentRow, restart: ReturnType<typeof useAgentRestart>) {
  const hasSwitchNote = showsSwitch(agent);
  const record = restart.record;
  const ownModel = record?.modelPair !== undefined;
  const isRefusal = ownModel && (record.status === "refused" || (record.status === "failed" && record.errorCode !== "answer-lost"));
  const sameAttempt = ownModel && agent.agentSwitch !== undefined
    && (agent.agentSwitch.id === record.previousSwitchId
      || (isRefusal && agent.agentSwitch.id === record.seenSwitchId && agent.agentSwitch.state === "closed"));
  const newerSwitch = hasSwitchNote && (!ownModel || !sameAttempt);
  const notice = !newerSwitch && ownModel ? restart.notice : null;
  return { notice, showSwitchNote: newerSwitch || (hasSwitchNote && notice === null) };
}

function GeminiModelControl({ offer, reason, model, modelSource, agent, noticeTarget, sendHeld = false }: {
  offer: Readonly<{ way: "restart"; models: readonly string[]; routeUnavailable?: string }>;
  reason: string | undefined;
  model: string | undefined;
  modelSource: AgentRow["modelSource"];
  agent: AgentRow;
  noticeTarget: HTMLElement | null;
  sendHeld?: boolean;
}): React.JSX.Element {
  const restart = useAgentRestart(restartSubjectOf(agent));
  const switchOpen = isOpenSwitch(agent.agentSwitch);
  const switching = agent.agentSwitch?.launch !== undefined
    && (agent.agentSwitch.state === "waiting" || agent.agentSwitch.state === "starting");
  const shown = shownGeminiModel(model, agent, offer.models);
  const oldModel = shown === "" ? undefined : shown;
  const modelUnconfirmed = modelSource === "unconfirmed"
    && (agent.agentSwitch === undefined || (agent.agentSwitch.launch !== undefined && agent.agentSwitch.state !== "stopped"));
  const changing = restart.busy || switching || modelUnconfirmed;
  const changingText = oldModel === undefined ? "Changing model" : `${oldModel}, changing`;
  const offReason = reason ?? (switchOpen ? "Switch in progress"
    : restart.busy ? "Changing model"
      : offer.routeUnavailable ?? (offer.models.length === 0 ? "Models unavailable" : undefined));
  const { notice, showSwitchNote } = geminiNoticeState(agent, restart);
  const [heldNotice, setHeldNotice] = useState<string | null>(null);
  const shownNotice = heldNotice ?? notice;
  const pick = (chosen: string): void => {
    if (offReason !== undefined) return;
    if (sendHeld) { setHeldNotice(NOT_CONNECTED_NOTICE); return; }
    setHeldNotice(null);
    restart.submitModel(splitGeminiModelPair(chosen));
  };
  return (
    <div className="ms-1 flex shrink-0 items-center gap-1 in-data-[agent-header-compact]:hidden">
      <div className="relative"><select aria-label="Model" aria-description={offReason} title={offReason}
        className="border border-border-strong bg-bg px-2 py-1 text-ink disabled:opacity-50" disabled={offReason !== undefined}
        value={shown} onChange={(event) => pick(event.currentTarget.value)}>
        <option value="" disabled>{offer.routeUnavailable ?? "Model unknown"}</option>
        {shown !== "" && !offer.models.includes(shown) ? <option value={shown} disabled>{shown}</option> : null}
        {offer.models.map((option) => <option key={option} value={option}>{option}</option>)}
      </select><CommandReason label="Model" reason={offReason} /></div>
      <span className="text-xs text-muted-foreground">Restarts in the same conversation</span>
      {noticeTarget === null ? null : createPortal(<>
        {changing ? <span role="status" data-model-state="" data-outcome="" title={changingText}>{changingText}</span> : null}
        {shownNotice === null ? null : <span role="status" data-model-state="" data-outcome="" title={shownNotice}>{shownNotice}</span>}
        {showSwitchNote ? <SwitchNote row={agent} /> : null}
      </>, noticeTarget)}
    </div>
  );
}

function MenuModelControl({ offer, reason, model, modelSource, agent, noticeTarget }: {
  offer: Readonly<{ send: CommandActions["send"]; models: readonly string[] }> | undefined;
  reason: string | undefined;
  model: string | undefined;
  modelSource: AgentRow["modelSource"];
  agent: Pick<AgentRow, "agentKind" | "assignment" | "liveness" | "questionId" | "background" | "feed">;
  noticeTarget: HTMLElement | null;
}): React.JSX.Element | null {
  const [state, dispatch] = useReducer(modelChangeReducer, { lastId: 0, sending: { kind: "idle" }, pending: { kind: "none" }, notice: null,
    reported: reportedModel(model), source: modelSource, agentKind: agent.agentKind });
  const nextId = useRef(0);
  const latestAgent = useRef(agent);
  latestAgent.current = agent;
  const activePickId = (): number => state.sending.kind === "sending" ? state.sending.id : state.pending.kind === "pending" ? state.pending.id : state.lastId;
  const activeId = activePickId();
  useEffect(() => {
    dispatch({ kind: "reading", id: activeId, model, source: modelSource, agentKind: agent.agentKind });
  }, [activeId, model, modelSource, agent.agentKind]);
  const { assignment, liveness, background, feed, questionId, agentKind } = agent;
  useEffect(() => {
    if (assignment === "working") dispatch({ kind: "work", id: activeId, background: background === true, feed });
    if (assignment === "waiting" && liveness === "idle" && questionId === null && background !== true) {
      dispatch({ kind: "idle", id: activeId, model, source: modelSource, agentKind, feed });
    }
  }, [activeId, assignment, liveness, background, feed, questionId, agentKind, model, modelSource]);

  const pick = (chosen: string): void => {
    if (offer === undefined) return;
    nextId.current += 1;
    const id = nextId.current;
    dispatch({ kind: "picked", id, model: chosen, previous: state.reported, source: modelSource });
    void offer.send(modelSwitchCommand(chosen)).then((reply) => dispatch({ kind: "answer", id, reply,
      working: latestAgent.current.feed === "live" && latestAgent.current.assignment === "working" && latestAgent.current.background !== true }));
  };

  const changing = state.sending.kind === "sending" || state.pending.kind === "pending" || state.source === "unconfirmed";
  const shownModel = (): string => state.sending.kind === "sending" ? state.sending.model : state.pending.kind === "pending" ? state.pending.model : state.reported ?? "";
  const shown = shownModel();
  const offReason = reason ?? (offer === undefined || offer.models.length === 0 ? "Feature unavailable"
    : state.sending.kind === "sending" ? "Changing model" : undefined);
  if (offer === undefined && state.notice === null && !changing) return null;
  return (
    <div className="ms-1 flex shrink-0 items-center gap-1 in-data-[agent-header-compact]:hidden">
      {offer === undefined && state.sending.kind === "idle" && state.pending.kind === "none" ? null : (
        <div className="relative"><select aria-label="Model" aria-description={offReason} title={offReason} className="border border-border-strong bg-bg px-2 py-1 text-ink disabled:opacity-50" disabled={offReason !== undefined}
          value={shown} onChange={(event) => pick(event.currentTarget.value)}>
          <option value="" disabled>Model unknown</option>
          {shown !== "" && offer?.models.includes(shown) !== true ? <option value={shown}>{shown}</option> : null}
          {offer?.models.map((option) => <option key={option} value={option}>{option}</option>)}
        </select><CommandReason label="Model" reason={offReason} /></div>
      )}
      {noticeTarget === null ? null : createPortal(<>
        {changing ? <span role="status" data-model-state="" data-outcome="" title="Changing model">Changing model</span> : null}
        {state.notice === null ? null : <span role="status" data-model-state="" data-outcome="" title={state.notice}>{state.notice}</span>}
      </>, noticeTarget)}
    </div>
  );
}
