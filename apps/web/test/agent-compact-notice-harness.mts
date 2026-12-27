import { createElement } from "react";
import { createRoot } from "react-dom/client";

import { AgentCompactControl } from "../src/features/agent/components/AgentCompactControl.tsx";
import type { CompactActions } from "../src/features/agent/compactRun.ts";

export interface CompactNoticeStory {
  /** The transcript has been read once. */
  read(): void;
  /** Session commands stop being offered. */
  withdraw(): void;
  /** The send comes back with no word on whether it arrived. */
  loseAnswer(): void;
}

export function mountCompactNotice(): CompactNoticeStory {
  const host = document.createElement("div");
  const notices = document.createElement("div");
  document.body.append(host, notices);
  const root = createRoot(host);
  let onRead: ((read: boolean) => void) | undefined;
  let answer: ((result: Awaited<ReturnType<CompactActions["send"]>>) => void) | undefined;
  const actions: CompactActions = {
    follow: () => ({
      controller: {
        getState: () => ({ items: [], status: "ready", failure: null }),
        onRead: (listener: (read: boolean) => void) => { onRead = listener; return () => undefined; },
      },
      release: () => undefined,
    } as unknown as ReturnType<CompactActions["follow"]>),
    send: () => new Promise((resolve) => { answer = resolve; }),
  };
  const show = (offered: CompactActions | undefined): void => root.render(createElement(AgentCompactControl,
    { actions: offered, disabled: false, idle: true, asking: false, noticeTarget: notices }));
  show(actions);
  return {
    read: () => onRead?.(true),
    withdraw: () => show(undefined),
    loseAnswer: () => answer?.({ outcome: "unknown", reason: "connection lost" }),
  };
}
