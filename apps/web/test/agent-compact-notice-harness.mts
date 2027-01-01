import type { AgentStateMessage } from "@cairn/contract";
import { createElement } from "react";
import { createRoot } from "react-dom/client";

import { HeaderCommands } from "../src/features/agent/components/AgentSurface.tsx";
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
    assignment: "waiting", liveness: "idle", questionId: null as string | null, background: false };
  let agent: typeof idle & Pick<AgentStateMessage, "compactPress"> = idle;
  let reply: Awaited<ReturnType<Extract<CompactControl, { kind: "available" }>["request"]>> = { outcome: "accepted" };
  let compact: CompactControl = { kind: "available", request: (step) => { sent.push(step); return Promise.resolve(reply); } };
  let sessions = 1;
  let offered: CommandActions | undefined = actions;
  const show = (): void => root.render(createElement(HeaderCommands,
    { agent: agent as never, actions: offered, compact, modelSwitch: { send: actions.send, models: ["opus", "haiku"] }, canSend: true, asking: false, noticeTarget: notices }));
  show();
  return {
    readPress: (compactPress) => { agent = { ...agent, compactPress }; show(); },
    reload: () => { root.unmount(); root = createRoot(host); show(); },
    setCompactReply: (outcome, reason) => { reply = outcome === "refused" ? { outcome, reason: reason ?? "Compact refused" } : { outcome }; },
    withdrawCompact: () => { compact = { kind: "unavailable", reason: "Update Cairn on that machine" }; show(); },
    withdraw: () => { offered = undefined; show(); },
    offer: () => { offered = actions; show(); },
    work: () => { agent = { ...agent, liveness: "working" }; show(); },
    ask: () => { agent = { ...agent, questionId: "question-1" }; show(); },
    rest: () => { agent = { ...agent, liveness: "idle", questionId: null }; show(); },
    nextSession: () => { sessions += 1; agent = { ...idle, sessionId: `session-${sessions}` }; show(); },
    sent: () => sent,
    deliver: () => answer?.({ outcome: "delivered" }),
    refuse: (reason) => answer?.({ outcome: "refused", reason }),
  };
}
