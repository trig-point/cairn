import type { SupportedAgentKind } from "@cairn/contract";
import { Loader2Icon } from "lucide-react";

import {
  QUESTION_FROM_SCREEN_DETAIL,
  inputUnknownDetail,
  inputUnknownLabel,
} from "../../shared/fleet/inputUnknownCopy.ts";
import type { InputUnknownReason } from "../../shared/fleet/model.ts";
import type { ChatFooterView } from "./liveStatus.ts";

type FooterWords = { title: string; detail?: string; action: string };

/** The three readings of the feed's screen inference; a quiet one never wears the caution colour. */
function inputUnknownWords(
  view: "checking" | "not-observed" | "input-unknown",
  inputUnknownReason: InputUnknownReason | undefined,
  agentKind: SupportedAgentKind | undefined,
): FooterWords {
  const reason = view === "checking" ? "screen-pending" : view === "not-observed" ? "not-observed" : inputUnknownReason;
  const label = inputUnknownLabel(reason);
  return {
    title: label.charAt(0).toUpperCase() + label.slice(1),
    detail: inputUnknownDetail(reason, agentKind),
    action: "Open Terminal",
  };
}

function footerWords(
  view: Exclude<ChatFooterView, "none">,
  agentName: string,
  inputUnknownReason: InputUnknownReason | undefined,
  agentKind: SupportedAgentKind | undefined,
): FooterWords {
  switch (view) {
    case "checking":
    case "not-observed":
    case "input-unknown":
      return inputUnknownWords(view, inputUnknownReason, agentKind);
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
        title: "Waiting on the terminal",
        detail: QUESTION_FROM_SCREEN_DETAIL,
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
  view,
  agentName,
  inputUnknownReason,
  agentKind,
  onShowTerminal,
}: {
  view: ChatFooterView;
  agentName: string;
  inputUnknownReason?: InputUnknownReason | undefined;
  agentKind?: SupportedAgentKind | undefined;
  onShowTerminal?: (() => void) | undefined;
}): React.JSX.Element | null {
  if (view === "none") {
    return null;
  }
  const words = footerWords(view, agentName, inputUnknownReason, agentKind);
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
