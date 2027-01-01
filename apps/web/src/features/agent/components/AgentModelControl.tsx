import { useEffect, useReducer, useRef } from "react";
import { createPortal } from "react-dom";

import { MODEL_SWITCH_NOTICES, UNRECORDED_LAUNCH_VALUE, modelMenuName, modelSwitchCommand, type SupportedAgentKind } from "@cairn/contract";
import type { AgentRow } from "../../../shared/fleet/model.ts";
import type { CommandActions, CommandReply } from "../commandRun.ts";
import { CommandReason } from "./AgentCommandControls.tsx";

type ModelSource = AgentRow["modelSource"];
type ModelPick = { id: number; model: string; previous: string | undefined; sawUnconfirmed: boolean; worked: boolean };
type Pending = { kind: "none" } | ({ kind: "pending" } & ModelPick);
type Sending = { kind: "idle" } | ({ kind: "sending" } & ModelPick);
type ModelState = { lastId: number; pending: Pending; sending: Sending; notice: string | null; reported: string | undefined; source: ModelSource; agentKind: SupportedAgentKind | undefined };
type ModelEvent =
  | { kind: "picked"; id: number; model: string; previous: string | undefined; source: ModelSource }
  | { kind: "answer"; id: number; reply: CommandReply; working: boolean }
  | { kind: "reading"; id: number; model: string | undefined; source: ModelSource; agentKind: SupportedAgentKind | undefined }
  | { kind: "work"; id: number; background: boolean; feed: AgentRow["feed"] }
  | { kind: "idle"; id: number; model: string | undefined; source: ModelSource; agentKind: SupportedAgentKind | undefined; feed: AgentRow["feed"] };

export function modelChangeReducer(state: ModelState, event: ModelEvent): ModelState {
  const matches = (picked: ModelPick, reported: string | undefined, kind: SupportedAgentKind | undefined): boolean => {
    const wanted = kind === undefined ? undefined : modelMenuName(kind, picked.model);
    const actual = kind === undefined || reported === undefined ? undefined : modelMenuName(kind, reported);
    return reported === undefined || reported === picked.model || (wanted !== undefined && actual !== undefined
      && wanted.name === actual.name && (wanted.version === undefined || wanted.version === actual.version));
  };
  const settle = (current: ModelState, picked: ModelPick, reported: string | undefined, kind: SupportedAgentKind | undefined): ModelState =>
    ({ ...current, pending: { kind: "none" }, notice: current.notice ?? (matches(picked, reported, kind) ? null : "Model not changed") });
  switch (event.kind) {
    case "picked":
      if (event.id <= state.lastId) return state;
      return { ...state, lastId: event.id, notice: null, sending: { kind: "sending", id: event.id, model: event.model,
        previous: event.previous, sawUnconfirmed: event.source === "unconfirmed", worked: false } };
    case "answer": {
      if (state.sending.kind !== "sending" || state.sending.id !== event.id) return state;
      const sending = state.sending;
      const answer = (): ModelState => {
        const { reply } = event;
        const switched = reply.outcome === "delivered" || (reply.outcome === "refused"
          && (reply.reason === MODEL_SWITCH_NOTICES["default-changed"] || reply.reason === MODEL_SWITCH_NOTICES["default-unchecked"]));
        if (switched) return { ...state, sending: { kind: "idle" }, pending: { ...sending, kind: "pending", worked: event.working },
          notice: reply.outcome === "refused" ? reply.reason : null };
        return { ...state, sending: { kind: "idle" }, notice: reply.outcome === "menu-open" ? "A menu is open on the agent"
          : reply.outcome === "refused" ? reply.reason : "Model change unknown" };
      };
      const next = answer();
      return next.pending.kind === "pending" && next.source === "live" && next.reported !== undefined
        && next.reported !== next.pending.previous && matches(next.pending, next.reported, next.agentKind)
        ? settle(next, next.pending, next.reported, next.agentKind) : next;
    }
    case "reading": {
      const reading = (): ModelState => {
        const active = state.sending.kind === "sending" ? state.sending.id : state.pending.kind === "pending" ? state.pending.id : state.lastId;
        if (event.id !== active) return state;
        const reported = event.model === UNRECORDED_LAUNCH_VALUE || event.model === "" ? undefined : event.model;
        if (reported === state.reported && event.source === state.source && event.agentKind === state.agentKind) return state;
        const next = { ...state, reported, source: event.source, agentKind: event.agentKind };
        if (state.sending.kind === "sending") return event.source !== "unconfirmed" ? next
          : { ...next, sending: { ...state.sending, sawUnconfirmed: true } };
        if (state.pending.kind !== "pending") return next;
        if (event.source === "unconfirmed") return { ...next, pending: { ...state.pending, sawUnconfirmed: true } };
        return event.source === "live" && (state.pending.sawUnconfirmed || (reported !== undefined && reported !== state.pending.previous))
          ? settle(next, state.pending, reported, event.agentKind) : next;
      };
      return reading();
    }
    case "work":
      if (state.sending.kind === "sending" || state.pending.kind !== "pending" || state.pending.id !== event.id
        || event.feed !== "live" || event.background) return state;
      return state.pending.worked ? state : { ...state, pending: { ...state.pending, worked: true } };
    case "idle":
      if (state.sending.kind === "sending" || state.pending.kind !== "pending" || state.pending.id !== event.id
        || !state.pending.worked || event.feed !== "live" || event.source !== "live") return state;
      return settle(state, state.pending, event.model === UNRECORDED_LAUNCH_VALUE ? undefined : event.model, event.agentKind);
  }
}

/** Picks another model for this session. Key it by the agent's session, so nothing carries over. */
export function AgentModelControl({ offer, reason, model, modelSource, agent, noticeTarget }: {
  /** Absent where no switch is offered; a run and its notice outlast that. */
  offer: Readonly<{ send: CommandActions["send"]; models: readonly string[] }> | undefined;
  reason: string | undefined;
  model: string | undefined;
  modelSource: ModelSource;
  agent: Pick<AgentRow, "agentKind" | "assignment" | "liveness" | "questionId" | "background" | "feed">;
  noticeTarget: HTMLElement | null;
}): React.JSX.Element | null {
  const [state, dispatch] = useReducer(modelChangeReducer, { lastId: 0, sending: { kind: "idle" }, pending: { kind: "none" }, notice: null,
    reported: model === UNRECORDED_LAUNCH_VALUE || model === "" ? undefined : model, source: modelSource, agentKind: agent.agentKind });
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
