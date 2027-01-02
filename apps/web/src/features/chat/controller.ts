import type { ChatClock, ChatSessionState } from "@cairn/chat-view/chatTypes";
import type { TranscriptReadMessage } from "@cairn/contract";

import {
  emptyTranscriptThread,
  mergeTranscriptRun,
  orderedTranscript,
  placeBackwardPage,
  placeForwardPage,
  type TranscriptItem,
  type TranscriptRun,
  type TranscriptThread,
} from "./merge.ts";
import type { ChatTranscriptTransport, TranscriptReadOutcome, TranscriptReadRequest } from "./transport.ts";

export type { ChatClock, ChatSessionState };

/** The sidecar refuses a second read of one session from one connection sooner than this. */
export const TRANSCRIPT_READ_FLOOR_MS = 500;
/** A read with no answer by then is treated as lost, so a dropped reply never stalls the chat. */
export const TRANSCRIPT_READ_DEADLINE_MS = 10_000;
/** An active first read still waiting after this gets one extra request; the first answer wins. */
export const FIRST_READ_RETRY_DELAY_MS = 2_000;
/** Absence long enough that reopening jumps to newest instead of paging forward from an old cursor. */
const LONG_ABSENCE_MS = 5 * 60 * 1_000;
const TRANSCRIPT_PAGE_LIMIT = 50;
/** Older pages read automatically to fill a gap before the chat stops and offers a button. */
const BRIDGE_PAGE_LIMIT = 4;
/**
 * The chat reads no older page once it holds this many items: every loaded item stays on the page,
 * and paging far back froze the tab (CAI-2209). A reader goes back minutes, not hours.
 */
export const CHAT_HISTORY_ITEM_CAP = 1_000;
/** An unviewed transcript holding more items than this is read again from its newest pages. */
export const CACHED_TRANSCRIPT_ITEM_BOUND = 1_500;

/** Refusals that say the machine cannot read this conversation, so retrying on a timer cannot help. */
const PERMANENT_REFUSALS: ReadonlySet<string> = new Set(["vendor-unsupported", "reader-version-unsupported"]);
/**
 * The reader is down. Codex reports a missing executable and an app-server that exited or timed
 * out alike, so the chat shows the failure and keeps trying at its interval.
 */
const READER_DOWN_REFUSAL = "reader-unavailable";

export function atHistoryItemCap(state: Pick<ChatSessionState, "items">): boolean {
  return state.items.length >= CHAT_HISTORY_ITEM_CAP;
}

export const browserChatClock: ChatClock = {
  now: () => Date.now(),
  schedule: (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
};

export interface ChatSessionOptions {
  readonly nodeId: string;
  readonly sessionId: string;
  readonly vendor: TranscriptReadMessage["vendor"];
  readonly readTranscript: ChatTranscriptTransport["readTranscript"];
  /** Ends a read that will get no reply, so the transport stops holding it. */
  readonly abandonRead: (requestId: string, ignoreLatePage?: boolean) => void;
  readonly clock: ChatClock;
  readonly intervalMs: number;
  /** Called when this chat starts or stops blocking background reads while opening. */
  readonly onOpeningChange?: (opening: boolean) => void;
}

export interface ChatSessionController {
  readonly getState: () => ChatSessionState;
  readonly isActive: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  /** Chat shown: read and poll. Hidden: no poll is sent until it is shown again. */
  readonly setActive: (active: boolean) => void;
  readonly setIntervalMs: (intervalMs: number) => void;
  /** While hidden, keep following at this interval, or stop following with null. */
  readonly setBackgroundIntervalMs: (intervalMs: number | null) => void;
  readonly loadOlder: () => void;
  /** Reads older pages again to fill a gap the chat stopped filling automatically. */
  readonly loadMissing: () => void;
  readonly retry: () => void;
  readonly dispose: () => void;
}

interface CursorPosition {
  readonly cursor: string;
  /** The item the cursor continues from, so a page read from it joins the thread in order. */
  readonly anchorId: string | undefined;
}

/**
 * The chat opens with the newest items read forward, which gives the forward cursor every poll
 * follows, then the newest items read backward, which gives the cursor older pages follow.
 */
type ReadPurpose = "newest" | "history" | "poll" | "older";

/**
 * A follow page puts its repeats first and ends them with its anchor; everything after the anchor
 * is new. A repeat the thread has never shown is left out until an older page reaches it.
 */
function withoutUnknownRepeats(
  ordered: readonly TranscriptItem[],
  page: readonly TranscriptItem[],
  anchorId: string | undefined,
): readonly TranscriptItem[] {
  const anchorIndex = anchorId === undefined ? -1 : page.findIndex((item) => item.itemId === anchorId);
  if (anchorIndex === -1) {
    return page;
  }
  const known = new Set(ordered.map((item) => item.itemId));
  return page.filter((item, index) => index > anchorIndex || known.has(item.itemId));
}

function newestRecordedAt(items: readonly TranscriptItem[]): string | null {
  let newest: string | null = null;
  let newestMs = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    const recordedMs = item.recordedAt === null ? Number.NaN : Date.parse(item.recordedAt);
    if (Number.isFinite(recordedMs) && recordedMs > newestMs) {
      newestMs = recordedMs;
      newest = item.recordedAt;
    }
  }
  return newest;
}

/** A list holding the same entries in the same order counts as the same value. */
function unchangedStateValue(current: unknown, next: unknown): boolean {
  if (Object.is(current, next)) {
    return true;
  }
  return Array.isArray(current) && Array.isArray(next) && current.length === next.length
    && current.every((entry, index) => Object.is(entry, next[index]));
}

export function createChatSessionController(options: ChatSessionOptions): ChatSessionController {
  const { clock } = options;
  const listeners = new Set<() => void>();
  let intervalMs = options.intervalMs;
  let backgroundIntervalMs: number | null = null;
  let active = false;
  let disposed = false;
  let wasOpening = false;
  let leftAt: number | null = null;
  /** The next poll after reopening must jump to newest if it has not reached the end. */
  let jumpToNewest = false;
  let thread: TranscriptThread = emptyTranscriptThread;
  let headCursor: CursorPosition | null = null;
  let tailCursor: CursorPosition | null = null;
  let newestLoaded = false;
  let historyLoaded = false;
  /** A poll brought an item it could not place, so the next read is the newest items backward. */
  let rejoinWanted = false;
  let olderWanted = false;
  /** The thread is being read again from nothing while the items read before stay shown. */
  let replacing = false;
  /** A failed transcript is still read; its failure stays shown until a page lands. */
  let retrying = false;
  let bridgePagesLeft = BRIDGE_PAGE_LIMIT;
  let inFlight: ReadPurpose | null = null;
  let lastSentAt: number | null = null;
  let lastPollSentAt: number | null = null;
  let retryNotBefore: number | null = null;
  let cancelWake: (() => void) | null = null;
  let cancelDeadline: (() => void) | null = null;
  let cancelHedge: (() => void) | null = null;
  /** Arms the first-read hedge timer when a background opening read becomes active. */
  let armHedge: (() => void) | null = null;
  /** Ends the read in flight with no outcome, when the chat is hidden or disposed. */
  let stopInFlight: (() => void) | null = null;
  let wakeAt: number | null = null;
  let state: ChatSessionState = {
    sessionId: options.sessionId,
    status: "loading",
    items: [],
    gapsAfter: [],
    unlinkedAfter: [],
    fillingGaps: false,
    reachedStart: false,
    loadingOlder: false,
    failure: null,
    connectionNote: null,
    newestRecordedAt: null,
  };

  // One rule for "who is being opened": a shown chat with a non-older read in flight, still loading
  // and without a connection note. Every transition out (answer, failure, Terminal, leave, dispose) calls this.
  function notifyOpening(): void {
    const opening = !disposed && active && inFlight !== null && inFlight !== "older"
      && state.status === "loading" && state.connectionNote === null;
    if (opening === wasOpening) return;
    wasOpening = opening;
    options.onOpeningChange?.(opening);
  }

  // Only fields that changed are applied, and nothing is announced when none did, so a poll that
  // finds nothing new re-renders nothing and an unchanged list keeps its identity.
  function publish(next: Partial<ChatSessionState>): void {
    const changedKeys = (Object.keys(next) as (keyof ChatSessionState)[])
      .filter((key) => !unchangedStateValue(state[key], next[key]));
    if (changedKeys.length === 0) {
      return;
    }
    state = { ...state, ...Object.fromEntries(changedKeys.map((key) => [key, next[key]])) };
    notifyOpening();
    for (const listener of listeners) listener();
  }

  function mergeRun(run: TranscriptRun): void {
    replacing = false;
    thread = mergeTranscriptRun(thread, run);
    const { items, gapsAfter, unlinkedAfter } = orderedTranscript(thread);
    publish({ items, gapsAfter, unlinkedAfter, newestRecordedAt: newestRecordedAt(items) });
  }

  function following(): boolean {
    return active || backgroundIntervalMs !== null;
  }

  function pollIntervalMs(): number {
    return active || backgroundIntervalMs === null ? intervalMs : backgroundIntervalMs;
  }

  /** The items the next page is placed against: none while the thread is being read again. */
  function placedItems(): readonly TranscriptItem[] {
    return replacing ? [] : state.items;
  }

  function bridgeWanted(): boolean {
    return active && historyLoaded && state.gapsAfter.length > 0 && bridgePagesLeft > 0;
  }

  function publishFilling(): void {
    const fillingGaps = state.gapsAfter.length > 0 && bridgePagesLeft > 0 && headCursor !== null && !state.reachedStart
      && !atHistoryItemCap(state);
    if (fillingGaps !== state.fillingGaps) {
      publish({ fillingGaps });
    }
  }

  function restart(): void {
    thread = emptyTranscriptThread;
    headCursor = null;
    tailCursor = null;
    newestLoaded = false;
    historyLoaded = false;
    rejoinWanted = false;
    olderWanted = false;
    jumpToNewest = false;
    bridgePagesLeft = BRIDGE_PAGE_LIMIT;
    lastPollSentAt = null;
    publish({
      status: "loading",
      items: [],
      gapsAfter: [],
      unlinkedAfter: [],
      fillingGaps: false,
      reachedStart: false,
      loadingOlder: false,
      failure: null,
      newestRecordedAt: null,
      waiting: undefined,
    });
  }

  /** Reads the thread again from the newest items, keeping what is shown until the first page lands. */
  function replace(): void {
    if (state.items.length === 0) {
      restart();
      return;
    }
    thread = emptyTranscriptThread;
    headCursor = null;
    tailCursor = null;
    newestLoaded = false;
    historyLoaded = false;
    rejoinWanted = false;
    olderWanted = false;
    jumpToNewest = false;
    bridgePagesLeft = BRIDGE_PAGE_LIMIT;
    lastPollSentAt = null;
    replacing = true;
  }

  /** Reads a failed transcript again from where reading stopped; the failure stays until a page lands. */
  function retryFailed(): void {
    retrying = true;
    retryNotBefore = null;
    lastPollSentAt = null;
  }

  // Paging older is allowed while hidden, so an earlier session above a divider can still page back.
  function nextPurpose(now: number): ReadPurpose | null {
    if (state.status === "failed" && !retrying) {
      return null;
    }
    if (!newestLoaded) {
      return following() ? "newest" : null;
    }
    if (!historyLoaded) {
      return following() ? "history" : null;
    }
    if ((olderWanted || bridgeWanted()) && headCursor !== null && !state.reachedStart && !atHistoryItemCap(state)) {
      return "older";
    }
    if (following() && rejoinWanted) {
      return "history";
    }
    if (following() && (lastPollSentAt === null || now >= lastPollSentAt + pollIntervalMs())) {
      return "poll";
    }
    return null;
  }

  function requestFor(purpose: ReadPurpose): TranscriptReadRequest {
    const base = {
      nodeId: options.nodeId,
      sessionId: options.sessionId,
      vendor: options.vendor,
      limit: TRANSCRIPT_PAGE_LIMIT,
    };
    if (purpose === "newest") {
      return { ...base, direction: "after" };
    }
    if (purpose === "history") {
      return { ...base, direction: "before" };
    }
    if (purpose === "older") {
      return { ...base, direction: "before", cursor: (headCursor as CursorPosition).cursor };
    }
    return { ...base, direction: "after", cursor: (tailCursor as CursorPosition).cursor };
  }

  function wake(at: number): void {
    if (wakeAt !== null && wakeAt <= at) {
      return;
    }
    cancelWake?.();
    wakeAt = at;
    cancelWake = clock.schedule(() => {
      cancelWake = null;
      wakeAt = null;
      pump();
    }, Math.max(0, at - clock.now()));
  }

  function clearWake(): void {
    cancelWake?.();
    cancelWake = null;
    wakeAt = null;
  }

  function pump(): void {
    if (disposed || inFlight !== null) {
      return;
    }
    const now = clock.now();
    const purpose = nextPurpose(now);
    if (purpose === null) {
      if (following() && historyLoaded && (state.status !== "failed" || retrying) && lastPollSentAt !== null) {
        wake(lastPollSentAt + pollIntervalMs());
      }
      return;
    }
    const earliest = Math.max(
      lastSentAt === null ? now : lastSentAt + TRANSCRIPT_READ_FLOOR_MS,
      retryNotBefore ?? now,
    );
    if (now < earliest) {
      wake(earliest);
      return;
    }
    send(purpose, now);
  }

  function send(purpose: ReadPurpose, now: number): void {
    const request = requestFor(purpose);
    const previousPollSentAt = lastPollSentAt;
    inFlight = purpose;
    lastSentAt = now;
    if (purpose === "poll") {
      lastPollSentAt = now;
    }
    const byOperator = purpose === "older" && olderWanted;
    if (byOperator) {
      publish({ loadingOlder: true });
    }
    const sentHeadCursor = headCursor;
    const sentTailCursor = tailCursor;
    let settled = false;
    let hedgeSent = false;
    const attempts = new Set<string>();
    const cancelTimers = (): void => {
      cancelDeadline?.(); cancelDeadline = null;
      cancelHedge?.(); cancelHedge = null;
      armHedge = null;
    };
    const abandonOther = (keepRequestId: string | null): void => {
      for (const attemptId of attempts) {
        if (attemptId !== keepRequestId) options.abandonRead(attemptId, keepRequestId !== null);
      }
      attempts.clear();
    };
    const finish = (outcome: TranscriptReadOutcome, winningId: string | null): void => {
      if (settled) return;
      settled = true;
      cancelTimers();
      abandonOther(winningId);
      stopInFlight = null;
      inFlight = null;
      if (disposed) {
        notifyOpening();
        return;
      }
      // A refused poll was not a poll: it is still due, and only the floor holds it back.
      if (purpose === "poll" && outcome.kind === "refused" && outcome.code === "too-soon") {
        lastPollSentAt = previousPollSentAt;
      }
      settle(purpose, byOperator, outcome, sentHeadCursor, sentTailCursor);
      notifyOpening();
      publishFilling();
      pump();
    };
    const sendAttempt = (isHedge: boolean): boolean => {
      let attemptId: string | null = null;
      let attemptSettled = false;
      const onAttemptSettle = (outcome: TranscriptReadOutcome): void => {
        if (settled || attemptSettled) return;
        attemptSettled = true;
        if (attemptId !== null) attempts.delete(attemptId);
        // A too-soon refusal or unsent hedge must not end another pending attempt for this page.
        const ignorable = (outcome.kind === "refused" && outcome.code === "too-soon")
          || (isHedge && outcome.kind === "not-sent");
        if (ignorable && attempts.size > 0) return;
        finish(outcome, attemptId);
      };
      attemptId = options.readTranscript(request, onAttemptSettle);
      if (attemptId === null) {
        if (!isHedge) finish({ kind: "not-sent", reason: "the read could not be sent" }, null);
        return false;
      }
      if (!attemptSettled && !settled) {
        attempts.add(attemptId);
        return true;
      }
      return false;
    };
    if (!sendAttempt(false)) return;
    // Every way a read ends without a reply goes through here, so the transport never holds it.
    cancelDeadline = clock.schedule(() => {
      finish({ kind: "no-answer", reason: "the machine did not answer in time" }, null);
    }, TRANSCRIPT_READ_DEADLINE_MS);
    if (purpose === "newest") {
      const scheduleHedge = (): void => {
        if (settled || hedgeSent || cancelHedge !== null || !active) return;
        const delayMs = Math.max(0, (lastSentAt ?? now) + FIRST_READ_RETRY_DELAY_MS - clock.now());
        cancelHedge = clock.schedule(() => {
          cancelHedge = null;
          if (settled || hedgeSent || disposed || !active) return;
          hedgeSent = true;
          armHedge = null;
          const previousSentAt = lastSentAt;
          lastSentAt = clock.now();
          if (!sendAttempt(true) && !settled) lastSentAt = previousSentAt;
        }, delayMs);
      };
      armHedge = scheduleHedge;
      scheduleHedge();
    }
    notifyOpening();
    stopInFlight = () => {
      settled = true;
      cancelTimers();
      abandonOther(null);
      stopInFlight = null;
      inFlight = null;
      notifyOpening();
      if (purpose === "poll") {
        lastPollSentAt = previousPollSentAt;
      }
      if (byOperator) {
        publish({ loadingOlder: false });
      }
    };
  }

  /** An older page is asked for again by the next scroll or Load them, never automatically. */
  function stopOlderAfterFailure(purpose: ReadPurpose, byOperator: boolean): void {
    if (purpose === "older" && byOperator) {
      olderWanted = false;
    } else if (purpose === "older") {
      bridgePagesLeft = 0;
    }
  }

  function takeJumpToNewest(purpose: ReadPurpose, reachedEnd: boolean): boolean {
    if (purpose !== "poll" || !jumpToNewest) return false;
    jumpToNewest = false;
    return !reachedEnd;
  }

  function settle(
    purpose: ReadPurpose,
    byOperator: boolean,
    outcome: TranscriptReadOutcome,
    sentHeadCursor: CursorPosition | null,
    sentTailCursor: CursorPosition | null,
  ): void {
    if (byOperator) {
      publish({ loadingOlder: false });
    }
    if (outcome.kind === "not-sent" || outcome.kind === "no-answer") {
      retryNotBefore = clock.now() + pollIntervalMs();
      stopOlderAfterFailure(purpose, byOperator);
      publish({ connectionNote: outcome.reason });
      return;
    }
    retryNotBefore = null;
    if (outcome.kind === "refused") {
      // A too-soon older page is still wanted; the floor only delays it.
      if (outcome.code !== "too-soon") {
        stopOlderAfterFailure(purpose, byOperator);
      }
      settleRefusal(outcome);
      return;
    }
    // An older page says nothing about what waits now.
    const { waiting } = outcome;
    publish({ connectionNote: null, ...(purpose === "older" || state.waiting?.join() === waiting?.join() ? {} : { waiting }) });
    if (state.status === "failed") {
      retrying = false;
      publish({ status: "ready", failure: null });
    }
    const ordered = placedItems();
    // An empty newest page gives a cursor with no item behind it, and the history read may have
    // shown items from either side of it, so nothing on the page can be placed against it.
    if (purpose === "poll" && sentTailCursor?.anchorId === undefined && ordered.length > 0) {
      if (takeJumpToNewest(purpose, outcome.reachedEnd)) {
        replace();
        return;
      }
      settleUnjoinedPoll(ordered, outcome);
      return;
    }
    if (purpose === "newest" || purpose === "poll") {
      const placed = placeForwardPage(ordered, withoutUnknownRepeats(ordered, outcome.items, sentTailCursor?.anchorId), sentTailCursor?.anchorId);
      mergeRun(placed.run);
      tailCursor = { cursor: outcome.cursor, anchorId: placed.reached };
      if (purpose === "newest") {
        newestLoaded = true;
        lastPollSentAt = lastSentAt;
        publish({ status: "ready" });
      } else if (takeJumpToNewest(purpose, outcome.reachedEnd) || (!active && state.items.length > CACHED_TRANSCRIPT_ITEM_BOUND)) {
        replace();
      }
      return;
    }
    if (purpose === "history") {
      settleHistory(ordered, outcome);
      return;
    }
    const placed = placeBackwardPage(ordered, outcome.items, sentHeadCursor?.anchorId);
    mergeRun(placed.run);
    headCursor = { cursor: outcome.cursor, anchorId: placed.reached };
    if (byOperator) {
      olderWanted = false;
    } else {
      bridgePagesLeft -= 1;
    }
    publish({ reachedStart: outcome.reachedEnd });
  }

  /**
   * The newest items read backward. Everything shown existed before the read, so the page is placed
   * backward from the session's newest end: it joins through any item it shares, and a page that
   * shares nothing sits past a gap, with its own cursor for the older pages that bridge it.
   */
  function settleHistory(ordered: readonly TranscriptItem[], page: Extract<TranscriptReadOutcome, { kind: "page" }>): void {
    const known = new Set(ordered.map((item) => item.itemId));
    const sharesAny = page.items.some((item) => known.has(item.itemId));
    mergeRun(placeBackwardPage(ordered, page.items, undefined).run);
    historyLoaded = true;
    rejoinWanted = false;
    if (headCursor === null || !sharesAny) {
      headCursor = { cursor: page.cursor, anchorId: page.items.at(-1)?.itemId };
      publish({ reachedStart: page.reachedEnd });
    }
  }

  /**
   * A follow page from a cursor with no known item behind it. A known item only takes its newer
   * revision. When every item is known, the new cursor continues from the last one, so the tail
   * joins there. An unknown item cannot be placed, so a history read brings it in.
   */
  function settleUnjoinedPoll(ordered: readonly TranscriptItem[], page: Extract<TranscriptReadOutcome, { kind: "page" }>): void {
    const known = new Set(ordered.map((item) => item.itemId));
    const knownItems = page.items.filter((item) => known.has(item.itemId));
    if (knownItems.length > 0) {
      mergeRun({ items: knownItems, links: [] });
    }
    const allKnown = page.items.length > 0 && knownItems.length === page.items.length;
    tailCursor = { cursor: page.cursor, anchorId: allKnown ? page.items.at(-1)?.itemId : undefined };
    if (knownItems.length < page.items.length) {
      rejoinWanted = true;
    }
  }

  function settleRefusal(outcome: Extract<TranscriptReadOutcome, { kind: "refused" }>): void {
    if (outcome.code === "too-soon") {
      return;
    }
    if (outcome.transcriptRefusal === "cursor-stale") {
      replace();
      return;
    }
    const permanent = outcome.code === "not-implemented"
      || (outcome.transcriptRefusal !== undefined && PERMANENT_REFUSALS.has(outcome.transcriptRefusal));
    const readerDown = outcome.transcriptRefusal === READER_DOWN_REFUSAL;
    retryNotBefore = clock.now() + pollIntervalMs();
    if (!permanent && !readerDown) {
      // Any other refusal is transient: it never stops following, and the items shown stay.
      publish({ connectionNote: outcome.message });
      return;
    }
    retrying = readerDown;
    if (!retrying) {
      clearWake();
    }
    publish({
      status: "failed",
      connectionNote: null,
      failure: {
        code: outcome.code,
        message: outcome.message,
        ...(outcome.transcriptRefusal === undefined ? {} : { transcriptRefusal: outcome.transcriptRefusal }),
        ...(readerDown && options.vendor === "muse" ? { museDown: true as const } : {}),
      },
    });
  }

  return {
    getState: () => state,
    isActive: () => active,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setActive: (nextActive) => {
      if (active === nextActive || disposed) {
        return;
      }
      active = nextActive;
      clearWake();
      if (!active) {
        leftAt = clock.now();
        jumpToNewest = false;
        cancelHedge?.();
        cancelHedge = null;
        // An older page may still load while hidden, for a session above a divider; a read that
        // keeps a hidden transcript current may finish too; nothing else may.
        if (inFlight !== "older" && backgroundIntervalMs === null) {
          stopInFlight?.();
        } else {
          notifyOpening();
        }
        pump();
        return;
      }
      // Opening the chat refreshes it at once, and reads again a transcript whose last read failed.
      if (state.status === "failed") {
        retryFailed();
      }
      jumpToNewest = newestLoaded && leftAt !== null && clock.now() - leftAt >= LONG_ABSENCE_MS;
      leftAt = null;
      lastPollSentAt = null;
      retryNotBefore = null;
      if (inFlight === "newest") {
        armHedge?.();
      }
      notifyOpening();
      pump();
    },
    setBackgroundIntervalMs: (nextIntervalMs) => {
      if (nextIntervalMs === backgroundIntervalMs || disposed) {
        return;
      }
      backgroundIntervalMs = nextIntervalMs;
      clearWake();
      if (backgroundIntervalMs === null && !active && inFlight !== "older") stopInFlight?.();
      pump();
    },
    setIntervalMs: (nextIntervalMs) => {
      if (nextIntervalMs === intervalMs) {
        return;
      }
      intervalMs = nextIntervalMs;
      clearWake();
      pump();
    },
    loadOlder: () => {
      if (olderWanted || state.reachedStart || !historyLoaded || atHistoryItemCap(state)) {
        return;
      }
      olderWanted = true;
      clearWake();
      pump();
    },
    loadMissing: () => {
      if (state.gapsAfter.length === 0 || bridgePagesLeft > 0) {
        return;
      }
      bridgePagesLeft = BRIDGE_PAGE_LIMIT;
      publishFilling();
      clearWake();
      pump();
    },
    retry: () => {
      if (state.status !== "failed") {
        return;
      }
      retryFailed();
      pump();
    },
    dispose: () => {
      disposed = true;
      clearWake();
      stopInFlight?.();
      notifyOpening();
      listeners.clear();
    },
  };
}
