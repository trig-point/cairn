import { Loader2Icon } from "lucide-react";

import type { ChatFooterStatus } from "./chatTypes.ts";

type FooterWords = { title: string; detail?: string | undefined; action: string };

function footerWords(status: Exclude<ChatFooterStatus, { view: "none" }>, agentName: string): FooterWords {
  switch (status.view) {
    case "checking":
    case "not-observed":
    case "input-unknown":
      return { title: status.title, detail: status.detail, action: "Open Terminal" };
    case "working":
      return {
        title: "Working",
        action: "View in Terminal",
      };
    case "blocked":
      return {
        title: "Waiting on the terminal",
        detail: `${agentName} is stopped at a prompt that only the terminal can answer, as read from the screen.`,
        action: "Open Terminal",
      };
    case "question":
      return {
        title: status.title,
        detail: status.detail,
        action: "Answer in Terminal",
      };
    case "unknown":
      return {
        title: "Input state unknown",
        detail: `The feed cannot tell whether ${agentName} is working or waiting.`,
        action: "Open Terminal",
      };
  }
}

/** The pinned slot under the messages: the agent's live status from the feed, never a control that sends input. */
export function ChatFooter({
  status,
  agentName,
  onShowTerminal,
}: {
  status: ChatFooterStatus;
  agentName: string;
  onShowTerminal?: (() => void) | undefined;
}): React.JSX.Element | null {
  if (status.view === "none") {
    return null;
  }
  const { view } = status;
  const words = footerWords(status, agentName);
  const needsHuman = view === "blocked" || view === "question" || view === "input-unknown";
  return (
    <div
      className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-border bg-surface px-3 py-2"
      data-chat-footer={view}
      role="status"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <span className={`${view === "working" ? "flex items-center gap-2 " : ""}text-step-0 font-semibold ${needsHuman ? "text-caution" : "text-ink"}`}>
          {view === "working" ? <Loader2Icon aria-hidden="true" className="size-4 motion-safe:animate-spin" /> : null}
          {words.title}
        </span>
        {words.detail === undefined ? null : <span className="text-step--1 text-ink-3">{words.detail}</span>}
      </div>
      {onShowTerminal === undefined ? null : (
        <button
          className="border border-border-strong px-3 py-1 text-step--1 text-ink"
          data-chat-footer-terminal
          onClick={onShowTerminal}
          type="button"
        >
          {words.action}
        </button>
      )}
    </div>
  );
}
