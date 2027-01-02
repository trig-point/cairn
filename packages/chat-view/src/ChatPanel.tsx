import { createContext, memo, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentType, type CSSProperties, type ReactNode, useMemo } from "react";

import type { LinearTeamKeysResponse } from "@cairn/contract";

import { AgentMarkdown } from "./AgentMarkdown.tsx";
import { ChatFooter } from "./ChatFooter.tsx";
import { chatTextSizeStyle, DEFAULT_CHAT_TEXT_SIZE, type ChatTextSize } from "./chatTextSize.ts";
import type { ChatClock, ChatFooterStatus, ChatReadFailure, ChatSentPrompt, ChatSessionState, TranscriptItem } from "./chatTypes.ts";
import { FullOutputSlotContext } from "./FullOutputView.tsx";
import { useGlossarySource } from "./GlossaryPopover.tsx";
import { describePromptSender } from "./sender.ts";
import { EchoContent, PromptContent, useEchoPictures } from "./sentImages.tsx";
import { useTicketFactsSource } from "./TicketLink.tsx";

export interface ChatSegmentView {
  /** Unique per segment: a session that returns after another is a new segment. */
  readonly segmentKey?: string | undefined;
  readonly sessionId: string;
  readonly state: ChatSessionState;
}

export interface ChatPanelViewProps {
  readonly machine: string;
  readonly agentName: string;
  /** Null when the pane lists no provider session, as a Codex pane before its first turn does. */
  readonly sessionId: string | null;
  readonly segments: readonly ChatSegmentView[];
  readonly intervalMs: number;
  readonly nowMs: number;
  /** Keeps the record age current on its own; without it the age is read once at nowMs. */
  readonly clock?: ChatClock | undefined;
  readonly onLoadOlder?: (() => void) | undefined;
  /** Reads the messages missing where a segment's thread shows a marker. */
  readonly onLoadMissing?: ((segmentIndex: number) => void) | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly onShowTerminal?: (() => void) | undefined;
  /** The Tool calls toggle: on shows each call as its own row, off leaves one marker per run of calls. */
  readonly toolCalls?: boolean | undefined;
  /** Turns the toggle on; a hidden-calls marker offers it. */
  readonly onShowToolCalls?: (() => void) | undefined;
  /** The pinned footer's live status; none leaves the slot empty. */
  readonly footer?: ChatFooterStatus | undefined;
  /** Why no older history is loaded, when the first segment holds as many items as it may. */
  readonly cappedNotice?: string | undefined;
  /** Sent prompts no recorded message has replaced yet, oldest first. */
  readonly echoes?: readonly ChatSentPrompt[] | undefined;
  /** The pane's session was replaced and its successor is not listed yet; reading is paused. */
  readonly sessionChanging?: boolean | undefined;
  /** The operator's chat text size for this browser; the app's body size unless set. */
  readonly textSize?: ChatTextSize | undefined;
  /** Whether tool rows start expanded; they start collapsed unless a story opens them. */
  readonly toolRowsOpen?: boolean | undefined;
  /** Leaves out the Conversation header and the frame, as the agent page does in every range. */
  readonly bare?: boolean | undefined;
  /** The current session's repository; bare numbers and hashes in its messages link there. */
  readonly githubRepo?: string | undefined;
  /** The host's Linear team keys; a ticket key links only when this names its team. */
  readonly teamKeys?: LinearTeamKeysResponse | undefined;
}

const SCROLL_EDGE_PX = 24;
/** The operator's messages fit their text and grow to the chat's width less this gutter, so they never read as the agent's. */
const OPERATOR_GUTTER = "pl-16";
/** Incoming prompts from another agent, automation, or an unverified source mirror the operator gutter on the left. */
const INCOMING_GUTTER = "pr-16";
const PROMPT_CARD_BASE = "flex min-w-0 max-w-full flex-col gap-1 border px-3 py-2 in-data-[agent-surface-compact=true]:gap-0.5 in-data-[agent-surface-compact=true]:py-1";

// One formatter for every row: building one per call cost more than the rest of a row's render.
const CLOCK_TIME_FORMAT = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });

function formatClockTime(recordedAt: string | null): string {
  if (recordedAt === null) {
    return "";
  }
  const recorded = new Date(recordedAt);
  if (Number.isNaN(recorded.getTime())) {
    return "";
  }
  return CLOCK_TIME_FORMAT.format(recorded);
}

function formatRecordAge(newestRecordedAt: string | null, nowMs: number): string {
  if (newestRecordedAt === null) {
    return "no record time read yet";
  }
  const ageSeconds = Math.max(0, Math.floor((nowMs - Date.parse(newestRecordedAt)) / 1000));
  if (ageSeconds < 60) {
    return `last record ${String(ageSeconds)}s ago`;
  }
  const ageMinutes = Math.floor(ageSeconds / 60);
  if (ageMinutes < 60) {
    return `last record ${String(ageMinutes)}m ago`;
  }
  return `last record ${String(Math.floor(ageMinutes / 60))}h ${String(ageMinutes % 60)}m ago`;
}

const MAX_RECORD_AGE_WAIT_MS = 60_000;

/** How long until the record age's words change: the next second under a minute, then the next minute. */
function msUntilRecordAgeChanges(newestRecordedAt: string, nowMs: number): number {
  const ageMs = nowMs - Date.parse(newestRecordedAt);
  if (!Number.isFinite(ageMs)) {
    return MAX_RECORD_AGE_WAIT_MS;
  }
  if (ageMs < 0) {
    return Math.min(MAX_RECORD_AGE_WAIT_MS, 1_000 - ageMs);
  }
  const unitMs = ageMs < 60_000 ? 1_000 : 60_000;
  return unitMs - (ageMs % unitMs);
}

// Ticks by itself so a poll that changes nothing need not re-render the panel to keep the age right.
function RecordAge({ newestRecordedAt, nowMs, clock }: {
  newestRecordedAt: string | null;
  nowMs: number;
  clock: ChatClock | undefined;
}): React.JSX.Element {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (clock === undefined || newestRecordedAt === null) {
      return undefined;
    }
    return clock.schedule(() => setTick((previous) => previous + 1), msUntilRecordAgeChanges(newestRecordedAt, clock.now()));
  }, [clock, newestRecordedAt, tick]);
  return <>{formatRecordAge(newestRecordedAt, clock === undefined ? nowMs : clock.now())}</>;
}

function formatRefreshInterval(intervalMs: number): string {
  if (intervalMs === 500) {
    return "updates every half second";
  }
  if (intervalMs === 1_000) {
    return "updates every second";
  }
  return `updates every ${String(intervalMs / 1_000)} seconds`;
}

/** The machine's refusal in the operator's words; the sidecar's own message is the fallback. */
function describeChatReadFailure(failure: ChatReadFailure, machine: string): string {
  switch (failure.transcriptRefusal) {
    case "vendor-unsupported":
      return `the connector on ${machine} has no reader for this agent's conversations`;
    case "reader-unavailable":
      return `the conversation reader on ${machine} is not available`;
    case "reader-version-unsupported":
      return `the agent's version on ${machine} is one the conversation reader cannot read`;
    default:
      break;
  }
  switch (failure.code) {
    case "not-implemented":
      return `the connector on ${machine} does not serve conversations`;
    case "reply-over-cap":
      return `a page of the conversation on ${machine} was too large to send`;
    case "machine-not-connected":
      return `${machine} is not connected`;
    default:
      return failure.message;
  }
}

/** A Muse conversation that can't be read says only that, with the reason in the tooltip. */
function ChatReadFailureText({ failure, machine, lead }: Readonly<{ failure: ChatReadFailure; machine: string; lead: string }>): React.JSX.Element {
  return failure.museDown === true
    ? <span title={`the Muse conversation file on ${machine} couldn't be read`}>Muse can&apos;t be read right now</span>
    : <>{lead} {machine}: {describeChatReadFailure(failure, machine)}.</>;
}

function ChatNotice({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <div className="flex flex-col items-start gap-3 px-4 py-6 text-step-0 text-ink" data-chat-notice>
      {children}
    </div>
  );
}

function CentredEvent({
  tone = "quiet",
  divider,
  children,
}: {
  tone?: "quiet" | "caution";
  divider?: "compaction" | "rewind" | "tools-reconnected" | undefined;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <div className="flex items-center gap-3 py-1" data-chat-divider={divider} data-chat-side="center">
      <hr className="m-0 min-w-3 flex-1 border-border" />
      <span className={tone === "caution" ? "text-center text-step--1 text-caution" : "text-center text-step--1 text-ink-3"}>
        {children}
      </span>
      <hr className="m-0 min-w-3 flex-1 border-border" />
    </div>
  );
}

function ClipNote({ item }: { item: Extract<TranscriptItem, { kind: "tool" | "you" | "agent" }> }): React.JSX.Element | null {
  if (!item.clip.clipped || item.clip.shownBytes === undefined || item.clip.totalBytes === undefined) {
    return null;
  }
  return (
    <span className="text-step--1 text-ink-2" data-chat-clip>
      shows the first {item.clip.shownBytes.toLocaleString()} of {item.clip.totalBytes.toLocaleString()} bytes
    </span>
  );
}

function DividerRow({ item }: { item: Extract<TranscriptItem, { kind: "divider" }> }): React.JSX.Element {
  const time = formatClockTime(item.recordedAt);
  const prefix = time.length === 0 ? "" : `${time} · `;
  if (item.reason === "tools-reconnected") {
    const by = item.sender?.name === undefined ? "" : ` by ${item.sender.name}`;
    return <CentredEvent divider="tools-reconnected">{prefix}Tools reconnected{by}</CentredEvent>;
  }
  return item.reason === "compaction" ? (
    <CentredEvent divider="compaction">{prefix}Context compacted · earlier messages remain here</CentredEvent>
  ) : (
    <CentredEvent divider="rewind" tone="caution">{prefix}Rewound here · messages above were abandoned</CentredEvent>
  );
}

/** Collapsed to one line until the operator asks; the body stays mounted so a fetched full output survives a collapse. */
function ToolRow({
  item,
  sessionId,
  startOpen,
}: {
  item: Extract<TranscriptItem, { kind: "tool" }>;
  sessionId: string;
  startOpen: boolean;
}): React.JSX.Element {
  const [open, setOpen] = useState(startOpen);
  const FullOutput = useContext(FullOutputSlotContext);
  const bodyId = useId();
  return (
    <article
      className={`flex justify-start${item.abandoned ? " opacity-60" : ""}`}
      data-chat-item={item.itemId}
      data-chat-kind="tool"
      data-chat-side="left"
      data-chat-tool-open={open}
    >
      <div className="flex w-full min-w-0 flex-col gap-2 border border-border bg-bg px-3 py-2">
        <button
          aria-controls={bodyId}
          aria-expanded={open}
          className="flex w-full min-w-0 items-baseline gap-x-3 !border-0 !bg-transparent !p-0 text-left text-step--1 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
          data-chat-tool-toggle
          onClick={() => setOpen((shown) => !shown)}
          type="button"
        >
          <span aria-hidden="true" className="shrink-0 font-mono text-ink-3">{open ? "▾" : "▸"}</span>
          <span className="shrink-0 font-mono text-ink-2">{item.toolName}</span>
          <span
            className={`min-w-0 flex-1 font-mono text-ink${open ? " break-all" : " truncate"}`}
            data-chat-input
            title={open ? undefined : item.inputSummary}
          >
            {item.inputSummary}
          </span>
          {item.text === null ? <span className="shrink-0 text-ink-2">running</span> : null}
          <time className="shrink-0 font-mono text-ink-2">{formatClockTime(item.recordedAt)}</time>
        </button>
        <div className="flex min-w-0 flex-col gap-2" data-chat-tool-body hidden={!open} id={bodyId}>
          {item.text === null ? (
            <span className="text-step--1 text-ink-2" data-chat-running>running · its output arrives when it finishes</span>
          ) : (
            <div
              aria-label={`output of ${item.toolName}`}
              className="m-0 max-h-56 overflow-auto whitespace-pre-wrap break-words border border-border bg-bg-sunk px-3 py-2 font-mono text-step--1 text-ink"
              data-chat-output
              role="region"
              tabIndex={0}
            >
              {item.text}
            </div>
          )}
          <ClipNote item={item} />
          {FullOutput === null ? null : <FullOutput item={item} sessionId={sessionId} />}
        </div>
        {item.abandoned ? <span className="text-step--1 text-ink-3">abandoned</span> : null}
      </div>
    </article>
  );
}

/** Draws an action beside a canceled message's mark. Without one, only the mark is shown. */
export const CanceledActionContext = createContext<ComponentType<{
  item: Extract<TranscriptItem, { kind: "you" }>;
}> | null>(null);

function PromptRow({
  item,
  machine,
}: {
  item: Extract<TranscriptItem, { kind: "you" }>;
  machine: string;
}): React.JSX.Element {
  const CanceledAction = useContext(CanceledActionContext);
  const sender = describePromptSender(item.sender, machine);
  const time = formatClockTime(item.recordedAt);
  const muted = item.abandoned ? " opacity-60" : "";
  const isRight = sender.side === "right";
  const rowClass = isRight ? `justify-end ${OPERATOR_GUTTER}` : `justify-start ${INCOMING_GUTTER}`;
  const cardTone = isRight
    ? "border-border-strong bg-accent/10"
    : sender.verified
      ? "border-ok/45 border-l-2 border-l-ok bg-ok/10"
      : "border-dashed border-border-strong bg-bg";
  const labelTone = isRight
    ? "font-semibold text-ink"
    : sender.verified
      ? "font-semibold text-ok"
      : "font-semibold text-ink-2";
  return (
    <article
      className={`flex ${rowClass}${muted}`}
      data-chat-item={item.itemId}
      data-chat-kind="you"
      data-chat-sender={sender.kind}
      data-chat-sender-verified={String(sender.verified)}
      data-chat-side={sender.side}
    >
      <div className={`${PROMPT_CARD_BASE} ${cardTone}`}>
        <div className={`flex items-baseline gap-2 text-step--1 ${isRight ? "justify-end" : ""}`}>
          <span className={labelTone} data-chat-sender-label>{sender.label}</span>
          <time className="font-mono text-ink-2">{time}</time>
        </div>
        <PromptContent item={item} />
        <ClipNote item={item} />
        {item.abandoned ? <span className="text-step--1 text-ink-2">abandoned</span> : null}
        {item.canceled === true ? (
          <span className="flex flex-wrap items-center gap-2 text-step--1 text-ink-2" data-chat-canceled>
            <span>Canceled</span>
            {CanceledAction === null ? null : <CanceledAction item={item} />}
          </span>
        ) : null}
      </div>
    </article>
  );
}

// Memoized so a new item re-renders only itself, not every message parsed before it.
const ChatItemRow = memo(function ChatItemRow({
  item,
  agentName,
  machine,
  sessionId,
  toolRowsOpen,
  githubRepo,
  teamKeys,
}: {
  item: TranscriptItem;
  agentName: string;
  machine: string;
  sessionId: string;
  toolRowsOpen: boolean;
  githubRepo: string | undefined;
  teamKeys: LinearTeamKeysResponse | undefined;
}): React.JSX.Element {
  const glossary = useGlossarySource();
  const ticketFacts = useTicketFactsSource();
  if (item.kind === "divider") {
    return <DividerRow item={item} />;
  }
  if (item.kind === "tool") {
    return <ToolRow item={item} sessionId={sessionId} startOpen={toolRowsOpen} />;
  }
  if (item.kind === "you") {
    return <PromptRow item={item} machine={machine} />;
  }
  const time = formatClockTime(item.recordedAt);
  const muted = item.abandoned ? " opacity-60" : "";
  return (
    <article
      className={`flex justify-start${muted}`}
      data-chat-item={item.itemId}
      data-chat-kind="agent"
      data-chat-side="left"
    >
      <div className="flex w-full min-w-0 flex-col gap-1 border border-transparent px-3 py-2">
        <div className="flex items-baseline gap-2 text-step--1">
          <span className="font-semibold text-ink">{agentName}</span>
          <time className="font-mono text-ink-2">{time}</time>
        </div>
        <AgentMarkdown githubRepo={githubRepo} glossary={glossary} teamKeys={teamKeys} text={item.text} ticketFacts={ticketFacts} />
        <ClipNote item={item} />
        {item.abandoned ? <span className="text-step--1 text-ink-2">abandoned</span> : null}
      </div>
    </article>
  );
});

/** A sent prompt before the session records it: on the operator's side, in the plain treatment. */
function EchoRow({ echo }: { echo: ChatSentPrompt }): React.JSX.Element {
  const pictures = useEchoPictures(echo.images);
  const status = echo.statusLabel ?? "sent, not yet received";
  return (
    <article className={`flex justify-end ${OPERATOR_GUTTER}`} data-chat-echo={echo.sendId} data-chat-side="right">
      <div className="flex min-w-0 max-w-full flex-col gap-1 border border-dashed border-border-strong bg-accent/10 px-3 py-2 in-data-[agent-surface-compact=true]:gap-0.5 in-data-[agent-surface-compact=true]:py-1">
        <div className="flex items-baseline justify-end gap-2 text-step--1">
          {/* A record has no status line, so beside pictures it goes where it adds no height. */}
          {pictures.length === 0 ? null : <span className="min-w-0 truncate text-ink-2" data-chat-echo-status>{status}</span>}
          <span className="font-semibold text-ink" data-chat-sender-label>You</span>
          <time className="font-mono text-ink-2">{formatClockTime(echo.sentAt)}</time>
        </div>
        <EchoContent pictures={pictures} text={echo.text} />
        {pictures.length === 0 ? <span className="text-right text-step--1 text-ink-2" data-chat-echo-status>{status}</span> : null}
        {echo.cancel === undefined ? null : (
          <button className="self-end border border-border-strong px-3 py-1 text-step--1 text-ink" data-chat-echo-cancel onClick={echo.cancel.press} type="button">{echo.cancel.label}</button>
        )}
      </div>
    </article>
  );
}

function EchoRows({ echoes }: { echoes: readonly ChatSentPrompt[] }): React.JSX.Element | null {
  if (echoes.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-col gap-3 px-3 pb-3" data-chat-echoes>
      {echoes.map((echo) => <EchoRow echo={echo} key={echo.sendId} />)}
    </div>
  );
}

/** A message's row and its distance from the log's top edge. */
interface RowPlace {
  readonly segmentKey: string;
  readonly itemId: string;
  readonly offsetPx: number;
}

interface MeasuredRow extends RowPlace {
  readonly heightPx: number;
}

/** The row being read at the last scroll or commit, with what was above it then. */
interface SeenRow extends MeasuredRow {
  readonly above: string | null;
}

function isAtBottom(element: HTMLElement): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= SCROLL_EDGE_PX;
}

// A session that returns after another repeats its item IDs, so a row is known by its segment too.
function segmentKeyOf(segment: ChatSegmentView): string {
  return segment.segmentKey ?? segment.sessionId;
}

function rowPlace(log: HTMLElement, row: HTMLElement): MeasuredRow {
  const box = row.getBoundingClientRect();
  return {
    segmentKey: row.closest<HTMLElement>("[data-chat-segment]")?.dataset.chatSegment ?? "",
    itemId: row.dataset.chatItem ?? "",
    offsetPx: box.top - log.getBoundingClientRect().top,
    heightPx: box.height,
  };
}

/** The items and gap markers above a row across every segment; null when the row is gone. A filling marker is lower. */
function contentAbove(segments: readonly ChatSegmentView[], place: RowPlace, hidden: ReadonlySet<TranscriptItem>): string | null {
  let items = 0;
  const markers: string[] = [];
  for (const segment of segments) {
    const holdsRow = segmentKeyOf(segment) === place.segmentKey;
    for (const item of segment.state.items) {
      if (holdsRow && item.itemId === place.itemId) {
        return `${String(items)} items, markers ${markers.join(" ")}`;
      }
      if (!hidden.has(item)) items += 1;
      if (segment.state.gapsAfter.includes(item.itemId)) {
        markers.push(segment.state.fillingGaps ? "filling" : "waiting");
      }
    }
  }
  return null;
}

/**
 * The first message whose bottom is below the log's top edge: the one the reader is looking at. The rows
 * are in order from top to bottom, so halving the search measures only a few of them.
 */
function firstVisibleRow(log: HTMLElement, segments: readonly ChatSegmentView[], hidden: ReadonlySet<TranscriptItem>): SeenRow | null {
  const logTop = log.getBoundingClientRect().top;
  const rows = log.querySelectorAll<HTMLElement>("[data-chat-item]");
  let first = 0;
  let end = rows.length;
  while (first < end) {
    const middle = Math.floor((first + end) / 2);
    if ((rows[middle] as HTMLElement).getBoundingClientRect().bottom > logTop) {
      end = middle;
    } else {
      first = middle + 1;
    }
  }
  let row = rows[first];
  if (row === undefined) {
    return null;
  }
  // A receipt can take a canceled row away, so a row that stays holds the place while one is on screen.
  const logBottom = log.getBoundingClientRect().bottom;
  for (let next = first; next < rows.length && (rows[next] as HTMLElement).getBoundingClientRect().top < logBottom; next += 1) {
    const candidate = rows[next] as HTMLElement;
    if (candidate.querySelector("[data-chat-canceled]") === null) {
      row = candidate;
      break;
    }
  }
  const place = rowPlace(log, row);
  return { ...place, above: contentAbove(segments, place, hidden) };
}

/** Scrolls the log, noting where it went so the scroll event that follows is not mistaken for the reader's. */
function scrollLog(log: HTMLElement, top: number, ownScrollTopRef: { current: number | null }): void {
  const before = log.scrollTop;
  log.scrollTop = top;
  if (log.scrollTop !== before) {
    ownScrollTopRef.current = log.scrollTop;
  }
}

function placeNow(log: HTMLElement, place: RowPlace): MeasuredRow | undefined {
  return Array.from(log.querySelectorAll<HTMLElement>("[data-chat-item]"))
    .filter((row) => row.dataset.chatItem === place.itemId)
    .map((row) => rowPlace(log, row))
    .find((row) => row.segmentKey === place.segmentKey);
}

function putRowBack(log: HTMLElement, place: RowPlace, ownScrollTopRef: { current: number | null }): void {
  const now = placeNow(log, place);
  if (now !== undefined) {
    scrollLog(log, log.scrollTop + now.offsetPx - place.offsetPx, ownScrollTopRef);
  }
}

function MissingMarker({ filling, onLoad }: { filling: boolean; onLoad?: (() => void) | undefined }): React.JSX.Element {
  return (
    <div className="flex items-center gap-3 py-1" data-chat-missing data-chat-side="center">
      <hr className="m-0 min-w-3 flex-1 border-border" />
      <span className="text-center text-step--1 text-caution" role="status">
        {filling ? "Loading messages missing here" : "Messages missing here"}
      </span>
      {filling || onLoad === undefined ? null : (
        <button className="border border-border-strong px-2 text-step--1 text-ink" onClick={onLoad} type="button">Load them</button>
      )}
      <hr className="m-0 min-w-3 flex-1 border-border" />
    </div>
  );
}

function HiddenCallsMarker({
  count,
  abandoned,
  onShow,
}: {
  count: number;
  abandoned: boolean;
  onShow?: ((marker: HTMLElement) => void) | undefined;
}): React.JSX.Element {
  const label = count === 1 ? "1 tool call hidden" : `${String(count)} tool calls hidden`;
  return (
    <div
      className={`flex items-center gap-3 py-1 in-data-[agent-surface-compact=true]:gap-2 in-data-[agent-surface-compact=true]:py-0 ${abandoned ? "opacity-60" : ""}`}
      data-chat-hidden-calls={count}
      data-chat-side="center"
    >
      <hr className="m-0 min-w-3 flex-1 border-border in-data-[agent-surface-compact=true]:min-w-0" />
      {onShow === undefined ? (
        <span className="text-center text-step--1 text-ink-3 in-data-[agent-surface-compact=true]:wrap-anywhere">{label}</span>
      ) : (
        <button
          className="border border-border px-2 text-center text-step--1 text-ink-3 in-data-[agent-surface-compact=true]:border-0! in-data-[agent-surface-compact=true]:bg-transparent! in-data-[agent-surface-compact=true]:px-1! in-data-[agent-surface-compact=true]:py-0! in-data-[agent-surface-compact=true]:wrap-anywhere in-data-[agent-surface-compact=true]:underline"
          onClick={(event) => onShow(event.currentTarget)}
          title="Show tool calls"
          type="button"
        >
          {label}
        </button>
      )}
      <hr className="m-0 min-w-3 flex-1 border-border in-data-[agent-surface-compact=true]:min-w-0" />
    </div>
  );
}

type ThreadRow =
  | { readonly kind: "item"; readonly item: TranscriptItem }
  | { readonly kind: "hidden-calls"; readonly firstItemId: string; readonly count: number; readonly abandoned: boolean }
  | { readonly kind: "missing"; readonly afterItemId: string };

/** With the toggle off, each run of tool calls not broken by a message, divider or gap becomes one marker. */
function threadRows(items: readonly TranscriptItem[], gapsAfter: readonly string[], toolCalls: boolean, hidden: ReadonlySet<TranscriptItem>): ThreadRow[] {
  const rows: ThreadRow[] = [];
  let hiddenRun: Extract<TranscriptItem, { kind: "tool" }>[] = [];
  const closeRun = (): void => {
    const [first] = hiddenRun;
    if (first !== undefined) {
      rows.push({
        kind: "hidden-calls",
        firstItemId: first.itemId,
        count: hiddenRun.length,
        abandoned: hiddenRun.every((call) => call.abandoned),
      });
    }
    hiddenRun = [];
  };
  for (const item of items) {
    if (item.kind === "tool" && !toolCalls) {
      hiddenRun.push(item);
    } else if (!hidden.has(item)) {
      closeRun();
      rows.push({ kind: "item", item });
    }
    if (gapsAfter.includes(item.itemId)) {
      closeRun();
      rows.push({ kind: "missing", afterItemId: item.itemId });
    }
  }
  closeRun();
  return rows;
}

/** One send never has two rows: its newest canceled item stays, and none once it was received. */
function hiddenCanceled(segments: readonly ChatSegmentView[]): ReadonlySet<TranscriptItem> {
  // A session shown twice holds the same objects in both parts; a second visit would hide its own row.
  const items = [...new Set(segments.flatMap((segment) => segment.state.items))];
  const shown = new Set(items.flatMap((item) => (item.kind === "you" && item.canceled !== true ? item.sends ?? [] : [])));
  const hidden = new Set<TranscriptItem>();
  for (const item of items.toReversed()) {
    if (item.kind !== "you" || item.canceled !== true || item.sends === undefined) continue;
    if (item.sends.every((id) => shown.has(id))) hidden.add(item);
    for (const id of item.sends) shown.add(id);
  }
  return hidden;
}

// Memoized because the page around it re-renders on every feed update and clock tick, and a
// thousand rows rebuilt each time keep the main thread busy while the operator types or pastes.
const ChatThread = memo(function ChatThread({
  segments,
  agentName,
  machine,
  toolCalls,
  echoes,
  onLoadOlder,
  onLoadMissing,
  onShowToolCalls,
  toolRowsOpen,
  githubRepo,
  teamKeys,
  cappedNotice,
}: {
  cappedNotice: string | undefined;
  segments: readonly ChatSegmentView[];
  agentName: string;
  machine: string;
  toolCalls: boolean;
  toolRowsOpen: boolean;
  echoes: readonly ChatSentPrompt[];
  onLoadOlder?: (() => void) | undefined;
  onLoadMissing?: ((segmentIndex: number) => void) | undefined;
  onShowToolCalls?: (() => void) | undefined;
  /** Already limited to the current session, which is the last segment. */
  githubRepo: string | undefined;
  teamKeys: LinearTeamKeysResponse | undefined;
}): React.JSX.Element {
  const logRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  /** Null while following. */
  const seenRef = useRef<SeenRow | null>(null);
  /** Where a clicked hidden-calls marker was, for the next commit only. */
  const shownCallsRef = useRef<RowPlace | null>(null);
  const wasHiddenRef = useRef(false);
  const ownScrollTopRef = useRef<number | null>(null);
  const lastTailRef = useRef<string | null>(null);
  const [jumpVisible, setJumpVisible] = useState(false);
  const firstSegment = segments[0];
  const lastSegment = segments.at(-1);
  const tailItem = lastSegment?.state.items.at(-1);
  const tailEcho = echoes.at(-1);
  const tailKey = tailEcho !== undefined
    ? `echo\u0000${tailEcho.sendId}`
    : tailItem === undefined ? null : `${lastSegment?.sessionId ?? ""}\u0000${tailItem.itemId}`;
  const loadingOlder = firstSegment?.state.loadingOlder === true;
  const hidden = useMemo(() => hiddenCanceled(segments), [segments]);

  useLayoutEffect(() => {
    const log = logRef.current;
    if (log === null) {
      return;
    }
    const tailChanged = tailKey !== lastTailRef.current;
    lastTailRef.current = tailKey;
    if (tailChanged && !followRef.current) {
      setJumpVisible(true);
    }
    const shownCalls = shownCallsRef.current;
    shownCallsRef.current = null;
    // A hidden log has no offsets to read; the size observer puts the row back when it is shown.
    if (log.clientHeight === 0 || wasHiddenRef.current) {
      return;
    }
    if (followRef.current) {
      scrollLog(log, log.scrollHeight, ownScrollTopRef);
    } else {
      const seen = seenRef.current;
      const place = shownCalls ?? (seen !== null && contentAbove(segments, seen, hidden) !== seen.above ? seen : null);
      if (place !== null) {
        putRowBack(log, place, ownScrollTopRef);
      }
    }
    seenRef.current = followRef.current ? null : firstVisibleRow(log, segments, hidden);
  }, [segments, hidden, echoes, tailKey, toolCalls, githubRepo, teamKeys]);

  // Any row growing below the log (status line, attachments, a taller composer) shrinks it without a
  // scroll event, so a follower is pinned on the log's own size change rather than on each cause. For any
  // other reader only a new width moves the text, because it rewraps the messages.
  useEffect(() => {
    const log = logRef.current;
    if (log === null) {
      return;
    }
    let width = log.clientWidth;
    const observer = new ResizeObserver(() => {
      if (log.clientHeight === 0) {
        wasHiddenRef.current = true;
        return;
      }
      if (followRef.current) {
        scrollLog(log, log.scrollHeight, ownScrollTopRef);
      } else if (seenRef.current !== null && (wasHiddenRef.current || log.clientWidth !== width)) {
        const seen = seenRef.current;
        const heightPx = placeNow(log, seen)?.heightPx ?? seen.heightPx;
        // A message that starts above the edge keeps the same share of itself there, so the line being read stays.
        const offsetPx = seen.offsetPx < 0 ? seen.offsetPx * heightPx / seen.heightPx : seen.offsetPx;
        seenRef.current = { ...seen, offsetPx, heightPx };
        putRowBack(log, seenRef.current, ownScrollTopRef);
      }
      width = log.clientWidth;
      wasHiddenRef.current = false;
    });
    observer.observe(log);
    return () => observer.disconnect();
  }, []);

  const handleScroll = (): void => {
    const log = logRef.current;
    // A log hidden on the Terminal side measures zero high at scrollTop 0, which reads as both the
    // bottom and the top; acting on that would re-arm follow and load an older page. The same holds
    // once it is shown again, until the size observer has put the row back.
    if (log === null || log.clientHeight === 0 || wasHiddenRef.current) {
      return;
    }
    const ownScroll = log.scrollTop === ownScrollTopRef.current;
    ownScrollTopRef.current = null;
    followRef.current = isAtBottom(log);
    if (followRef.current) {
      setJumpVisible(false);
    }
    seenRef.current = followRef.current ? null : firstVisibleRow(log, segments, hidden);
    const canLoadOlder = firstSegment !== undefined
      && !firstSegment.state.reachedStart
      && !firstSegment.state.loadingOlder
      && firstSegment.state.status === "ready"
      && cappedNotice === undefined;
    if (!ownScroll && log.scrollTop <= SCROLL_EDGE_PX && canLoadOlder && onLoadOlder !== undefined) {
      onLoadOlder();
    }
  };

  // The first call of the run takes the marker's place, so the reader stays where they clicked.
  const showCallsAt = onShowToolCalls === undefined
    ? undefined
    : (segmentKey: string, itemId: string, marker: HTMLElement): void => {
      const log = logRef.current;
      if (log !== null) {
        shownCallsRef.current = { segmentKey, itemId, offsetPx: marker.getBoundingClientRect().top - log.getBoundingClientRect().top };
      }
      onShowToolCalls();
    };

  const jumpToLatest = (): void => {
    const log = logRef.current;
    if (log === null) {
      return;
    }
    followRef.current = true;
    scrollLog(log, log.scrollHeight, ownScrollTopRef);
    setJumpVisible(false);
  };

  const firstItem = firstSegment?.state.items[0];
  const startLabel = firstSegment?.state.reachedStart === true
    ? `Session starts here${firstItem?.recordedAt == null ? "" : ` · ${new Date(firstItem.recordedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`}`
    : cappedNotice ?? (loadingOlder ? "Loading older messages" : "Scroll up for older messages");

  return (
    <div className="relative min-h-0 flex-1 pointer-coarse:min-h-[44px]">
      <div
        aria-label="Session conversation"
        className="flex h-full flex-col gap-3 overflow-auto overscroll-contain px-3 py-3 in-data-[agent-surface-compact=true]:py-1 pointer-coarse:min-h-[44px]"
        data-chat-log
        onScroll={handleScroll}
        ref={logRef}
        role="log"
        tabIndex={0}
      >
        <p className="m-0 text-center text-step--1 text-ink-3" data-chat-start>{startLabel}</p>
        {segments.map((segment, segmentIndex) => (
          <div className="flex flex-col gap-3 in-data-[agent-surface-compact=true]:gap-1" data-chat-segment={segmentKeyOf(segment)} data-chat-session={segment.sessionId} key={segmentKeyOf(segment)}>
            {segmentIndex === 0 ? null : (
              <CentredEvent tone="caution">Session changed · now {segment.sessionId}</CentredEvent>
            )}
            {threadRows(segment.state.items, segment.state.gapsAfter, toolCalls, hidden).map((row) => {
              if (row.kind === "item") {
                return (
                  <ChatItemRow
                    agentName={agentName}
                    githubRepo={segmentIndex === segments.length - 1 ? githubRepo : undefined}
                    item={row.item}
                    key={row.item.itemId}
                    machine={machine}
                    sessionId={segment.sessionId}
                    teamKeys={teamKeys}
                    toolRowsOpen={toolRowsOpen}
                  />
                );
              }
              if (row.kind === "hidden-calls") {
                return (
                  <HiddenCallsMarker
                    abandoned={row.abandoned}
                    count={row.count}
                    key={`hidden\u0000${row.firstItemId}`}
                    onShow={showCallsAt === undefined ? undefined : (marker) => showCallsAt(segmentKeyOf(segment), row.firstItemId, marker)}
                  />
                );
              }
              return (
                <MissingMarker
                  filling={segment.state.fillingGaps}
                  key={`missing\u0000${row.afterItemId}`}
                  onLoad={onLoadMissing === undefined ? undefined : () => onLoadMissing(segmentIndex)}
                />
              );
            })}
          </div>
        ))}
        {echoes.map((echo) => <EchoRow echo={echo} key={echo.sendId} />)}
      </div>
      {jumpVisible ? (
        <button
          className="absolute bottom-3 left-1/2 -translate-x-1/2 border border-border-strong bg-surface px-3 py-1 text-step--1 text-ink"
          data-chat-jump
          onClick={jumpToLatest}
          type="button"
        >
          Jump to latest
        </button>
      ) : null}
    </div>
  );
});

type ChatBodyProps = Pick<
  ChatPanelViewProps,
  | "cappedNotice"
  | "agentName"
  | "githubRepo"
  | "machine"
  | "teamKeys"
  | "onLoadMissing"
  | "onLoadOlder"
  | "onRetry"
  | "onShowTerminal"
  | "onShowToolCalls"
  | "segments"
  | "sessionId"
> & {
  readonly toolCalls: boolean;
  readonly toolRowsOpen: boolean;
  readonly echoes: readonly ChatSentPrompt[];
  readonly sessionChanging: boolean;
};

function ChatBody({
  agentName,
  cappedNotice,
  echoes,
  githubRepo,
  teamKeys,
  machine,
  onLoadMissing,
  onLoadOlder,
  onRetry,
  onShowTerminal,
  onShowToolCalls,
  segments,
  sessionId,
  sessionChanging,
  toolCalls,
  toolRowsOpen,
}: ChatBodyProps): React.JSX.Element {
  const current = segments.at(-1);
  const anyItems = segments.some((segment) => segment.state.items.length > 0);
  if ((sessionId === null && !sessionChanging) || (current?.state.status === "ready" && !anyItems && current.state.reachedStart)) {
    return (
      <div className="min-h-0 flex-1 overflow-auto">
        <ChatNotice><p className="m-0">No conversation yet</p></ChatNotice>
        <EchoRows echoes={echoes} />
      </div>
    );
  }
  const failure = current?.state.status === "failed" ? current.state.failure : null;
  const failureActions = (
    <div className="flex flex-wrap gap-2">
      {onRetry === undefined ? null : (
        <button className="border border-border-strong px-3 py-1 text-step--1 text-ink" onClick={onRetry} type="button">Try again</button>
      )}
      {onShowTerminal === undefined ? null : (
        <button className="border border-border px-3 py-1 text-step--1 text-ink" onClick={onShowTerminal} type="button">Open Terminal</button>
      )}
    </div>
  );
  if (failure !== null && !anyItems) {
    return (
      <ChatNotice>
        <p className="m-0" role="alert">
          <ChatReadFailureText failure={failure} machine={machine} lead="Chat could not be read from" />
        </p>
        {failureActions}
      </ChatNotice>
    );
  }
  const connectionNote = current?.state.connectionNote ?? null;
  if (!anyItems && current?.state.status !== "ready") {
    return (
      <div className="min-h-0 flex-1 overflow-auto">
        <ChatNotice>
          <p className="m-0" role="status">Reading the conversation from {machine}.</p>
          {connectionNote === null ? null : (
            <p className="m-0 text-step--1 text-ink-3">Not read yet: {connectionNote}. Trying again.</p>
          )}
        </ChatNotice>
        <EchoRows echoes={echoes} />
      </div>
    );
  }
  return (
    <>
      {failure === null ? null : (
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-1" data-chat-refresh-failure>
          <p className="m-0 text-step--1 text-ink" role="alert">
            <ChatReadFailureText failure={failure} machine={machine} lead="Not refreshed from" />
          </p>
          {failureActions}
        </div>
      )}
      {connectionNote === null ? null : (
        <p className="m-0 border-b border-border px-3 py-1 text-step--1 text-ink-3" role="status">
          Not refreshed: {connectionNote}. Trying again.
        </p>
      )}
      <ChatThread
        agentName={agentName}
        cappedNotice={cappedNotice}
        echoes={echoes}
        githubRepo={!sessionChanging && current?.sessionId === sessionId ? githubRepo : undefined}
        machine={machine}
        onLoadMissing={onLoadMissing}
        onLoadOlder={onLoadOlder}
        onShowToolCalls={onShowToolCalls}
        segments={segments}
        teamKeys={teamKeys}
        toolCalls={toolCalls}
        toolRowsOpen={toolRowsOpen}
      />
    </>
  );
}

const CHAT_FRAMED_CLASS = "flex h-full min-h-0 flex-col border border-border-strong bg-surface text-ink";
const CHAT_BARE_CLASS = "flex h-full min-h-0 flex-col bg-bg text-ink";

export function ChatPanelView({
  machine,
  agentName,
  sessionId,
  segments,
  intervalMs,
  nowMs,
  clock,
  onLoadMissing,
  onLoadOlder,
  onRetry,
  onShowTerminal,
  toolCalls = true,
  onShowToolCalls,
  footer = { view: "none" },
  cappedNotice,
  echoes = [],
  sessionChanging = false,
  textSize = DEFAULT_CHAT_TEXT_SIZE,
  toolRowsOpen = false,
  bare = false,
  githubRepo,
  teamKeys,
}: ChatPanelViewProps): React.JSX.Element {
  const current = segments.at(-1);
  const header = bare ? (
    sessionChanging ? (
      <p className="m-0 px-3 py-2 text-step--1 text-caution" data-chat-session-changing role="status">Session changing</p>
    ) : null
  ) : (
    <header className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-border px-3 py-2 text-step--1">
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="font-semibold text-ink">Conversation</span>
        <span className="min-w-0 truncate font-mono text-ink-2" data-chat-session-id title={sessionId ?? undefined}>
          {sessionId === null ? "no session listed" : `session ${sessionId}`}
        </span>
        {sessionChanging ? (
          <span className="text-caution" data-chat-session-changing role="status">Session changing</span>
        ) : null}
      </span>
      <span className="text-ink-3" data-chat-record-age>
        {current === undefined ? "no records read" : <RecordAge clock={clock} newestRecordedAt={current.state.newestRecordedAt} nowMs={nowMs} />}
        {" · "}
        {formatRefreshInterval(intervalMs)}
      </span>
    </header>
  );

  return (
    <section
      aria-label="Agent chat"
      className={bare ? CHAT_BARE_CLASS : CHAT_FRAMED_CLASS}
      data-agent-chat
      data-chat-text-size={textSize}
      style={chatTextSizeStyle(textSize) as CSSProperties}
    >
      {header}
      <ChatBody
        agentName={agentName}
        cappedNotice={cappedNotice}
        echoes={echoes}
        githubRepo={githubRepo}
        machine={machine}
        onLoadMissing={onLoadMissing}
        onLoadOlder={onLoadOlder}
        onRetry={onRetry}
        onShowTerminal={onShowTerminal}
        onShowToolCalls={onShowToolCalls}
        segments={segments}
        sessionChanging={sessionChanging}
        sessionId={sessionId}
        teamKeys={teamKeys}
        toolCalls={toolCalls}
        toolRowsOpen={toolRowsOpen}
      />
      <ChatFooter onShowTerminal={onShowTerminal} status={footer} />
    </section>
  );
}

/** The Chat side when the machine cannot serve it: the reason, never a spinner or an empty list. */
export function ChatUnavailable({
  reason,
  onShowTerminal,
  bare = false,
}: {
  reason: string;
  onShowTerminal?: (() => void) | undefined;
  /** Leaves out the Conversation header and the frame, as the agent page does in every range. */
  bare?: boolean | undefined;
}): React.JSX.Element {
  return (
    <section
      aria-label="Agent chat"
      className={bare ? CHAT_BARE_CLASS : CHAT_FRAMED_CLASS}
      data-agent-chat
      data-chat-unavailable
    >
      {bare ? null : (
        <header className="border-b border-border px-3 py-2 text-step--1">
          <span className="font-semibold text-ink">Conversation</span>
        </header>
      )}
      <ChatNotice>
        <p className="m-0" role="status">{reason}</p>
        {onShowTerminal === undefined ? null : (
          <button className="border border-border-strong px-3 py-1 text-step--1 text-ink" onClick={onShowTerminal} type="button">Open Terminal</button>
        )}
      </ChatNotice>
    </section>
  );
}
