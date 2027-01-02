import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useContext, useSyncExternalStore } from "react";

import { CanceledActionContext, ChatPanelView, type ChatPanelViewProps, type ChatSegmentView } from "@cairn/chat-view/ChatPanel";
import { SentCopiesProvider, type SentCopies } from "@cairn/chat-view/sentImages";
import type { ChatFooterStatus } from "@cairn/chat-view/chatTypes";
import type { LinearTeamKeysResponse, SupportedAgentKind, TranscriptReadMessage } from "@cairn/contract";

import { inputUnknownDetail, inputUnknownLabel, QUESTION_FROM_SCREEN_DETAIL } from "../../shared/fleet/inputUnknownCopy.ts";
import type { InputUnknownReason } from "../../shared/fleet/model.ts";
import { formatCount } from "../../shared/viewerFormat.ts";

import { useChatRefreshInterval } from "../settings/index.ts";
import { CancelWaitingContext, canceledEdits, useOptionalSendTransport } from "../send/index.ts";
import {
  atHistoryItemCap,
  browserChatClock,
  CHAT_HISTORY_ITEM_CAP,
  type ChatClock,
  type ChatSessionController,
} from "./controller.ts";
import { useChatTextSize } from "./chatTextSize.ts";
import type { ChatSentPrompt } from "./echo.ts";
import { FullOutputScopeProvider, type FullOutputScope } from "./FullOutput.tsx";
import type { FullOutputAvailability } from "./fullOutput.ts";
import {
  workingFooter,
  type ChatFooterView,
  type ChatInputState,
  type WorkingBaseline,
} from "./liveStatus.ts";
import type { TranscriptItem } from "./merge.ts";
import { useChatTranscriptCache } from "./transcriptCache.ts";
import { useChatTranscriptTransport } from "./transport.ts";

export { ChatUnavailable } from "@cairn/chat-view/ChatPanel";

export interface ChatPanelProps extends Omit<ChatPanelViewProps, "footer" | "cappedNotice"> {
  /** The pinned footer's live status; none leaves the slot empty. */
  readonly footer?: ChatFooterView | undefined;
  /** Why an unknown input state is unknown, and whose prompt it is, for the footer's words. */
  readonly inputUnknownReason?: InputUnknownReason | undefined;
  readonly agentKind?: SupportedAgentKind | undefined;
}

function footerStatus(
  view: ChatFooterView,
  inputUnknownReason: InputUnknownReason | undefined,
  agentKind: SupportedAgentKind | undefined,
): ChatFooterStatus {
  switch (view) {
    case "checking":
    case "not-observed":
    case "input-unknown": {
      const reason = view === "checking" ? "screen-pending" : view === "not-observed" ? "not-observed" : inputUnknownReason;
      const label = inputUnknownLabel(reason);
      return { view, title: label.charAt(0).toUpperCase() + label.slice(1), detail: inputUnknownDetail(reason, agentKind) };
    }
    case "question":
      return { view, title: "Waiting on the terminal", detail: QUESTION_FROM_SCREEN_DETAIL };
    default:
      return { view };
  }
}

function CanceledEditButton({ item }: Readonly<{ item: Extract<TranscriptItem, { kind: "you" }> }>): React.JSX.Element | null {
  const sendIds = item.sends;
  const canEdit = useSyncExternalStore(
    canceledEdits.subscribe,
    () => item.clip.clipped !== true && sendIds !== undefined && sendIds.length > 0 && sendIds.every((sendId) => canceledEdits.has(sendId)),
    () => false,
  );
  if (!canEdit || sendIds === undefined) return null;
  return (
    <button
      aria-label="Edit canceled message"
      className="border border-border-strong px-2 py-0.5 text-step--1 text-ink pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
      data-chat-canceled-edit
      onClick={() => {
        for (const sendId of sendIds) canceledEdits.edit(sendId);
      }}
      type="button"
    >
      Edit
    </button>
  );
}

/** The package's panel, given the app's words for the history cap and the footer. */
export function ChatPanel({ footer = "none", inputUnknownReason, agentKind, ...view }: ChatPanelProps): React.JSX.Element {
  const first = view.segments[0];
  return (
    <CanceledActionContext value={CanceledEditButton}>
      <ChatPanelView
        {...view}
        cappedNotice={first !== undefined && atHistoryItemCap(first.state)
          ? `Only the latest ${formatCount(CHAT_HISTORY_ITEM_CAP)} messages are shown. Older history is not loaded.`
          : undefined}
        footer={footerStatus(footer, inputUnknownReason, agentKind)}
      />
    </CanceledActionContext>
  );
}

interface ManagedSegment {
  readonly segmentKey: string;
  readonly sessionId: string;
  readonly controller: ChatSessionController;
  readonly unsubscribe: () => void;
  /** Hands the transcript back to the cache, which keeps it for the next visit. */
  readonly release: () => void;
}

function releaseSegment(segment: ManagedSegment): void {
  segment.unsubscribe();
  segment.controller.setActive(false);
  segment.release();
}

export interface AgentChatProps {
  readonly nodeId: string;
  readonly paneId: string;
  readonly agentName: string;
  readonly sessionId: string | null;
  readonly vendor: TranscriptReadMessage["vendor"];
  /** True while the Chat side is shown: only then does the chat poll. */
  readonly active: boolean;
  readonly onShowTerminal?: (() => void) | undefined;
  /** The switcher's Tool calls toggle, on unless the switcher says otherwise. */
  readonly toolCalls?: boolean | undefined;
  readonly onShowToolCalls?: (() => void) | undefined;
  /** What the feed says the agent is doing, for the pinned footer; idle unless the page says. */
  readonly inputState?: ChatInputState | undefined;
  readonly inputUnknownReason?: InputUnknownReason | undefined;
  readonly agentKind?: SupportedAgentKind | undefined;
  /** The composer's prompts, oldest first; sends predating the first chat visit are not echoed. */
  readonly sentPrompts?: readonly ChatSentPrompt[] | undefined;
  /** Whether the machine serves a clipped call's full output; unavailable unless the page says. */
  readonly fullOutput?: FullOutputAvailability | undefined;
  /**
   * The page saw this session replaced and its successor is not listed yet: the transcript read so
   * far stays shown, its reader stops polling, and the next session prop starts a new segment.
   */
  readonly sessionChanging?: boolean | undefined;
  readonly clock?: ChatClock | undefined;
  /** Leaves out the Conversation header and the frame, as the agent page does in every range. */
  readonly bare?: boolean | undefined;
  readonly githubRepo?: string | undefined;
  readonly teamKeys?: LinearTeamKeysResponse | undefined;
}

/**
 * The footer's view. Working is measured from the thread as the chat first read it while the
 * feed said working, so a page still loading, or an older page, is never taken for the reply.
 */
function footerFor(
  inputState: ChatInputState,
  baselineRef: { current: WorkingBaseline | null },
  threadRead: boolean,
  items: readonly TranscriptItem[],
  toolCalls: boolean,
): ChatFooterView {
  const footer = workingFooter(inputState, baselineRef.current, threadRead, items, toolCalls);
  baselineRef.current = footer.baseline;
  return footer.view;
}

/** The list from the last render while every entry matches, so memoized children see no change. */
function useUnchangedList<Entry>(list: readonly Entry[], same: (previous: Entry, next: Entry) => boolean): readonly Entry[] {
  const previousRef = useRef(list);
  const previous = previousRef.current;
  const unchanged = previous.length === list.length && list.every((entry, index) => same(previous[index] as Entry, entry));
  if (!unchanged) {
    previousRef.current = list;
  }
  return previousRef.current;
}

function sameSegmentView(previous: ChatSegmentView, next: ChatSegmentView): boolean {
  return previous.segmentKey === next.segmentKey && previous.sessionId === next.sessionId && previous.state === next.state;
}

function sameEcho(previous: ChatSentPrompt, next: ChatSentPrompt): boolean {
  return previous.sendId === next.sendId && previous.text === next.text && previous.sentAt === next.sentAt
    && previous.statusLabel === next.statusLabel;
}

/** A callback whose identity changes only when it appears or goes, and that always calls the latest one. */
function useLatestCallback(callback: (() => void) | undefined): (() => void) | undefined {
  const latestRef = useRef(callback);
  useLayoutEffect(() => {
    latestRef.current = callback;
  });
  const present = callback !== undefined;
  return useMemo(() => (present ? () => latestRef.current?.() : undefined), [present]);
}

/**
 * The chat of one pane. Each provider session the pane lists gets its own reader; a change of
 * session keeps the earlier one above a divider and moves the polling to the new one.
 */
export function AgentChat({
  nodeId,
  paneId,
  agentName,
  sessionId,
  vendor,
  active,
  onShowTerminal,
  toolCalls = true,
  onShowToolCalls,
  inputState = "idle",
  inputUnknownReason,
  agentKind,
  sentPrompts = [],
  fullOutput,
  sessionChanging = false,
  clock = browserChatClock,
  bare = false,
  githubRepo,
  teamKeys,
}: AgentChatProps): React.JSX.Element {
  const transport = useChatTranscriptTransport();
  const sendTransport = useOptionalSendTransport();
  const { interval } = useChatRefreshInterval();
  const cache = useChatTranscriptCache(transport, clock, interval);
  const textSize = useChatTextSize();
  const segmentsRef = useRef<ManagedSegment[]>([]);
  const segmentSerialRef = useRef(0);
  const intervalRef = useRef(interval);
  const activeRef = useRef(active);
  const sessionChangingRef = useRef(sessionChanging);
  const [, setVersion] = useState(0);
  const baselineRef = useRef<WorkingBaseline | null>(null);
  intervalRef.current = interval;
  activeRef.current = active;
  sessionChangingRef.current = sessionChanging;

  useLayoutEffect(() => {
    return () => {
      for (const segment of segmentsRef.current) releaseSegment(segment);
      segmentsRef.current = [];
    };
  }, [nodeId, vendor, cache]);

  // A layout effect, so a transcript already cached is on screen in the first paint.
  useLayoutEffect(() => {
    if (sessionId === null) {
      segmentsRef.current.at(-1)?.controller.setActive(false);
      return;
    }
    if (segmentsRef.current.at(-1)?.sessionId === sessionId) {
      return;
    }
    const replaced = segmentsRef.current.at(-1);
    replaced?.controller.setActive(false);
    if (replaced !== undefined) {
      // A new provider session is a new transcript; the replaced one leaves the cache.
      cache.remove({ nodeId, vendor, sessionId: replaced.sessionId });
    }
    // The first segment stays live so it can still page older; a later one it replaces is done.
    if (replaced !== undefined && segmentsRef.current.length > 1) {
      releaseSegment(replaced);
    }
    segmentSerialRef.current += 1;
    const held = cache.hold({ nodeId, vendor, sessionId });
    const controller = held.controller;
    controller.setIntervalMs(intervalRef.current);
    const unsubscribe = controller.subscribe(() => setVersion((version) => version + 1));
    segmentsRef.current = [
      ...segmentsRef.current,
      { segmentKey: `segment-${String(segmentSerialRef.current)}`, sessionId, controller, unsubscribe, release: held.release },
    ];
    controller.setActive(activeRef.current && !sessionChangingRef.current);
    setVersion((version) => version + 1);
  }, [cache, nodeId, sessionId, vendor]);

  useLayoutEffect(() => {
    segmentsRef.current.at(-1)?.controller.setActive(active && sessionId !== null && !sessionChanging);
  }, [active, sessionChanging, sessionId]);

  useEffect(() => {
    for (const segment of segmentsRef.current) {
      segment.controller.setIntervalMs(interval);
    }
  }, [interval]);

  const segments = segmentsRef.current;
  // A pane with no session yet shows no conversation, unless it is a replaced session's successor:
  // then the transcript already read stays shown through the gap.
  const segmentStates = useUnchangedList(sessionId === null && !sessionChanging ? [] : segments.map((segment) => ({
    segmentKey: segment.segmentKey,
    sessionId: segment.sessionId,
    state: segment.controller.getState(),
  })), sameSegmentView);
  const items = segmentStates.flatMap((segment) => segment.state.items);
  const threadRead = sessionId === null || segmentStates.at(-1)?.state.status === "ready";
  const footer = footerFor(inputState, baselineRef, threadRead, items, toolCalls);
  const echoes = useUnchangedList(
    cache.echoes.pending({ nodeId, vendor, paneId }, sentPrompts, sessionId),
    sameEcho,
  );
  const copies = useMemo((): SentCopies => {
    const scope = { nodeId, vendor, paneId };
    return {
      of: (imageId) => cache.echoes.copyOf(scope, imageId),
      drawn: (imageId) => cache.echoes.releaseCopy(scope, imageId),
    };
  }, [cache, nodeId, paneId, vendor]);
  const cancelRef = useContext(CancelWaitingContext);
  const waiting = segmentStates.at(-1)?.state.waiting?.join() ?? "";
  const shownEchoes = useMemo(() => {
    const held = waiting === "" ? [] : waiting.split(",").map((id) => echoes.find((echo) => echo.sendId === id));
    // Only when the page has every waiting message can each go back into the box.
    if (cancelRef === null || held.length === 0 || !held.every((echo) => echo !== undefined)) return echoes;
    const cancel = { label: held.length === 1 ? "Cancel" : "Cancel all", press: () => cancelRef.current?.(held) } as const;
    return echoes.map((echo) => held.includes(echo) ? { ...echo, cancel } : echo);
  }, [cancelRef, echoes, waiting]);
  // Not undone on unmount: a closed chat's echoes still end with their sends.
  useEffect(() => {
    if (sendTransport !== null) cache.echoes.follow(sendTransport.store);
  }, [cache, sendTransport]);
  // The page builds its availability afresh on each render; the scope changes only with its value.
  const fullOutputKind = fullOutput?.kind ?? "unavailable";
  const fullOutputReason = fullOutput?.kind === "unavailable" ? fullOutput.reason : `the connector on ${nodeId} does not serve full output`;
  const fullOutputScope = useMemo((): FullOutputScope => ({
    nodeId,
    vendor,
    currentSessionId: sessionId,
    availability: fullOutputKind === "available" ? { kind: "available" } : { kind: "unavailable", reason: fullOutputReason },
  }), [fullOutputKind, fullOutputReason, nodeId, sessionId, vendor]);
  const loadMissing = useCallback((segmentIndex: number) => segmentsRef.current[segmentIndex]?.controller.loadMissing(), []);
  const loadOlder = useCallback(() => segmentsRef.current[0]?.controller.loadOlder(), []);
  const retry = useCallback(() => segmentsRef.current.at(-1)?.controller.retry(), []);
  const showTerminal = useLatestCallback(onShowTerminal);
  const showToolCalls = useLatestCallback(onShowToolCalls);
  return (
    <FullOutputScopeProvider value={fullOutputScope}>
      <SentCopiesProvider value={copies}>
        <ChatPanel
          agentName={agentName}
          agentKind={agentKind}
          bare={bare}
          echoes={shownEchoes}
          footer={footer}
          githubRepo={githubRepo}
          inputUnknownReason={inputUnknownReason}
          intervalMs={interval}
          machine={nodeId}
          nowMs={clock.now()}
          clock={clock}
          onLoadMissing={loadMissing}
          onLoadOlder={loadOlder}
          onRetry={retry}
          onShowTerminal={showTerminal}
          onShowToolCalls={showToolCalls}
          segments={segmentStates}
          sessionChanging={sessionChanging}
          sessionId={sessionId}
          teamKeys={teamKeys}
          textSize={textSize}
          toolCalls={toolCalls}
        />
      </SentCopiesProvider>
    </FullOutputScopeProvider>
  );
}
