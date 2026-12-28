import { createElement } from "react";
import { createRoot } from "react-dom/client";

import { HeaderCommands } from "../src/features/agent/components/AgentSurface.tsx";
import type { CommandActions } from "../src/features/agent/commandRun.ts";

export interface CompactNoticeStory {
  /** The transcript has been read once. */
  read(): void;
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
  /** The send comes back with no word on whether it arrived. */
  loseAnswer(): void;
  /** The send comes back delivered. */
  deliver(): void;
  /** The machine refuses the send with this reason. */
  refuse(reason: string): void;
}

export function mountCompactNotice(): CompactNoticeStory {
  const host = document.createElement("div");
  const notices = document.createElement("div");
  document.body.append(host, notices);
  const root = createRoot(host);
  let onRead: ((read: boolean) => void) | undefined;
  let answer: ((result: Awaited<ReturnType<CommandActions["send"]>>) => void) | undefined;
  const sent: string[] = [];
  const actions: CommandActions = {
    follow: () => ({
      controller: {
        getState: () => ({ items: [], status: "ready", failure: null }),
        onRead: (listener: (read: boolean) => void) => { onRead = listener; return () => undefined; },
      },
      release: () => undefined,
    } as unknown as ReturnType<CommandActions["follow"]>),
    send: (command) => new Promise((resolve) => { sent.push(command); answer = resolve; }),
  };
  const idle = { agentKind: "claude", machine: "machine-a", sessionId: "session-1", occurrenceId: "occurrence-a",
    assignment: "waiting", liveness: "idle", questionId: null as string | null, background: false };
  let agent = idle;
  let sessions = 1;
  let offered: CommandActions | undefined = actions;
  const show = (): void => root.render(createElement(HeaderCommands,
    { agent: agent as never, actions: offered, modelSwitch: { send: actions.send, models: ["opus", "haiku"] }, canSend: true, asking: false, noticeTarget: notices }));
  show();
  return {
    read: () => onRead?.(true),
    withdraw: () => { offered = undefined; show(); },
    offer: () => { offered = actions; show(); },
    work: () => { agent = { ...agent, liveness: "working" }; show(); },
    ask: () => { agent = { ...agent, questionId: "question-1" }; show(); },
    rest: () => { agent = { ...agent, liveness: "idle", questionId: null }; show(); },
    nextSession: () => { sessions += 1; agent = { ...idle, sessionId: `session-${sessions}` }; show(); },
    sent: () => sent,
    loseAnswer: () => answer?.({ outcome: "unknown", reason: "connection lost" }),
    deliver: () => answer?.({ outcome: "delivered" }),
    refuse: (reason) => answer?.({ outcome: "refused", reason }),
  };
}
