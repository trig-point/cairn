import { MODEL_SWITCH_NOTICES, UNRECORDED_LAUNCH_VALUE, modelMenuName, type SupportedAgentKind } from "@cairn/contract";
import type { AgentRow } from "../../../shared/fleet/model.ts";
import type { CommandReply } from "../commandRun.ts";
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
export const reportedModel = (model: string | undefined): string | undefined => model === UNRECORDED_LAUNCH_VALUE || model === "" ? undefined : model;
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
        const reported = reportedModel(event.model);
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
      return settle(state, state.pending, reportedModel(event.model), event.agentKind);
  }
}
