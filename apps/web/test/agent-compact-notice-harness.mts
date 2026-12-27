import { createElement } from "react";
import { createRoot } from "react-dom/client";

import { AgentCommandControls } from "../src/features/agent/components/AgentCommandControls.tsx";
import type { CommandActions } from "../src/features/agent/commandRun.ts";

export interface CompactNoticeStory {
  /** The transcript has been read once. */
  read(): void;
  /** Session commands stop being offered. */
  withdraw(): void;
  /** The commands sent so far. */
  sent(): readonly string[];
  /** The send comes back with no word on whether it arrived. */
  loseAnswer(): void;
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
  const show = (offered: CommandActions | undefined): void => root.render(createElement(AgentCommandControls,
    { actions: offered, disabled: false, idle: true, asking: false, noticeTarget: notices }));
  show(actions);
  return {
    read: () => onRead?.(true),
    withdraw: () => show(undefined),
    sent: () => sent,
    loseAnswer: () => answer?.({ outcome: "unknown", reason: "connection lost" }),
  };
}
