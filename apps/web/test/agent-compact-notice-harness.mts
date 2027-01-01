import type { AgentStateMessage } from "@cairn/contract";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { AgentSurface, HeaderCommands, type AgentSurfaceProps } from "../src/features/agent/components/AgentSurface.tsx";
import { LeaseYours } from "../src/features/agent/components/AgentSurface.stories.tsx";
import { AgentViewRow } from "../src/features/agent/components/AgentViewRow.tsx";
import { PaneSizeContext } from "../src/shared/paneSize.ts";
import type { CommandActions, CompactControl } from "../src/features/agent/commandRun.ts";

export interface CompactNoticeStory {
  /** Session commands stop being offered. */
  withdraw(): void;
  /** Session commands are offered again. */
  offer(): void;
  /** The agent starts a turn. */
  work(): void;
  /** The agent asks a question. */
  ask(): void;
  /** The agent is idle again, with nothing asked. */
  rest(): void;
  /** The agent reports another session. */
  nextSession(): void;
  /** The commands sent so far. */
  sent(): readonly string[];
  readPress(press: AgentStateMessage["compactPress"]): void;
  reload(): void;
  setCompactReply(outcome: "accepted" | "unknown" | "refused", reason?: string): void;
  withdrawCompact(): void;
  /** The send comes back delivered. */
  deliver(): void;
  /** The machine refuses the send with this reason. */
  refuse(reason: string): void;
  background(): void;
  disconnect(): void;
  restOffline(): void;
  connect(): void;
  reportModel(model: string, source: "unconfirmed" | "live"): void;
  emptyModels(): void;
  offerSonnet(): void;
}

export function mountCompactNotice(): CompactNoticeStory {
  const host = document.createElement("div");
  const notices = document.createElement("div");
  document.body.append(host, notices);
  let root = createRoot(host);
  let answer: ((result: Awaited<ReturnType<CommandActions["send"]>>) => void) | undefined;
  const sent: string[] = [];
  const actions: CommandActions = {
    send: (command) => new Promise((resolve) => { sent.push(command); answer = resolve; }),
  };
  const idle = { agentKind: "claude", machine: "machine-a", sessionId: "session-1", occurrenceId: "occurrence-a",
    assignment: "waiting", liveness: "idle", questionId: null as string | null, background: false,
    model: "sonnet", modelSource: "live" as "unconfirmed" | "live", feed: "live" as "live" | "dropped" };
  let agent: typeof idle & Pick<AgentStateMessage, "compactPress"> = idle;
  let reply: Awaited<ReturnType<Extract<CompactControl, { kind: "available" }>["request"]>> = { outcome: "accepted" };
  let compact: CompactControl = { kind: "available", request: (step) => { sent.push(step); return Promise.resolve(reply); } };
  let sessions = 1;
  let offered: CommandActions | undefined = actions;
  let canSend = true;
  let models: readonly string[] = ["opus", "haiku"];
  const show = (): void => flushSync(() => root.render(createElement(HeaderCommands,
    { agent: agent as never, actions: offered, compact, modelSwitch: { send: actions.send, models }, canSend,
      inputReason: canSend ? null : "feed dropped", asking: false, noticeTarget: notices })));
  show();
  return {
    readPress: (compactPress) => { agent = { ...agent, compactPress }; show(); },
    reload: () => { root.unmount(); root = createRoot(host); show(); },
    setCompactReply: (outcome, reason) => { reply = outcome === "refused" ? { outcome, reason: reason ?? "Compact refused" } : { outcome }; },
    withdrawCompact: () => { compact = { kind: "unavailable", reason: "Update Cairn on that machine" }; show(); },
    withdraw: () => { offered = undefined; show(); },
    offer: () => { offered = actions; show(); },
    work: () => { agent = { ...agent, assignment: "working", liveness: "live" }; show(); },
    ask: () => { agent = { ...agent, questionId: "question-1" }; show(); },
    rest: () => { agent = { ...agent, assignment: "waiting", liveness: "idle", questionId: null, background: false, feed: "live" }; canSend = true; show(); },
    background: () => { agent = { ...agent, assignment: "working", liveness: "live", background: true }; show(); },
    disconnect: () => { canSend = false; agent = { ...agent, feed: "dropped" }; show(); },
    restOffline: () => { agent = { ...agent, assignment: "waiting", liveness: "idle", background: false, feed: "dropped" }; show(); },
    connect: () => { canSend = true; agent = { ...agent, feed: "live" }; show(); },
    reportModel: (model, modelSource) => { agent = { ...agent, model, modelSource }; show(); },
    emptyModels: () => { models = []; show(); },
    offerSonnet: () => { models = ["opus", "haiku", "sonnet"]; show(); },
    nextSession: () => { sessions += 1; agent = { ...idle, sessionId: `session-${sessions}` }; show(); },
    sent: () => sent,
    deliver: () => answer?.({ outcome: "delivered" }),
    refuse: (reason) => answer?.({ outcome: "refused", reason }),
  };
}

export function mountDraftSurface(): { refresh(): void } {
  const host = document.createElement("div");
  document.body.append(host);
  const send: CommandActions["send"] = () => Promise.resolve({ outcome: "delivered" });
  const props = LeaseYours.args as AgentSurfaceProps;
  const agent: AgentSurfaceProps["agent"] = { ...props.agent, agentKind: "claude", assignment: "waiting",
    liveness: "idle", questionId: null };
  delete agent.background;
  const root = createRoot(host);
  const refresh = (): void => root.render(createElement(AgentSurface, { ...props, agent, question: null,
    onCommand: { send }, compact: { kind: "available", request: () => Promise.resolve({ outcome: "accepted" }) },
    modelSwitch: { send, models: ["opus", "haiku"] } }));
  refresh();
  return { refresh };
}

export function mountFixedSize(): { sent(): readonly boolean[] } {
  const host = document.createElement("div");
  document.body.append(host);
  const props = LeaseYours.args as AgentSurfaceProps;
  const agent = { ...props.agent, paneSize: "kept" as const, cairnAgentId: "agent-a" };
  const sent: boolean[] = [];
  createRoot(host).render(createElement(PaneSizeContext.Provider, { value: (_target, fixed) => { sent.push(fixed); return Promise.resolve(true); } },
    createElement(AgentViewRow, { agent, switcherId: "view", view: "chat", onSelect: () => undefined,
      chatTabLabel: "Chat", toolCalls: false, onToolCallsChange: () => undefined })));
  return { sent: () => sent };
}
