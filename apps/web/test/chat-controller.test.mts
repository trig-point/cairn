import assert from "node:assert/strict";
import test from "node:test";
import { parseServerMessage } from "@cairn/contract";

import {
  createChatSessionController,
  FIRST_READ_RETRY_DELAY_MS,
  TRANSCRIPT_READ_DEADLINE_MS,
  TRANSCRIPT_READ_FLOOR_MS,
  type ChatSessionController,
} from "../src/features/chat/controller.ts";
import type { TranscriptItem } from "../src/features/chat/merge.ts";
import type { TranscriptReadOutcome, TranscriptReadRequest } from "../src/features/chat/transport.ts";
import { ChatTranscriptStore } from "../src/features/chat/transport.ts";
import { chatAvailability } from "../src/features/chat/availability.ts";
import { SteppedClock } from "./support/transcript-test-support.mts";

interface SentRead {
  readonly request: TranscriptReadRequest;
  readonly atMs: number;
  readonly settle: (outcome: TranscriptReadOutcome) => void;
}

function createHarness(intervalMs = 1_000) {
  const clock = new SteppedClock();
  const sent: SentRead[] = [];
  const abandoned: string[] = [];
  const controller = createChatSessionController({
    nodeId: "orbit",
    sessionId: "session-a",
    vendor: "claude",
    clock,
    intervalMs,
    readTranscript: (request, onSettle) => {
      sent.push({ request, atMs: clock.now(), settle: onSettle });
      return `read-${String(sent.length)}`;
    },
    abandonRead: (requestId) => { abandoned.push(requestId); },
  });
  return { clock, sent, abandoned, controller };
}

function message(itemId: string, revision = 1, kind: "you" | "agent" = "agent"): TranscriptItem {
  return {
    kind,
    itemId,
    revision,
    recordedAt: "2026-09-29T16:00:00.000Z",
    text: `${itemId} r${String(revision)}`,
    clip: { clipped: false },
    abandoned: false,
  };
}

function page(items: readonly TranscriptItem[], cursor: string, reachedEnd = true): TranscriptReadOutcome {
  return { kind: "page", items: [...items], cursor, reachedEnd };
}

function itemIds(controller: ChatSessionController): readonly string[] {
  return controller.getState().items.map((item) => item.itemId);
}

// Session order is s1, s2, s3 and so on; the ids sort differently, so an id sort cannot pass for it.
const sessionIds = ["m-kilo", "m-bravo", "m-yankee", "m-alpha", "m-tango", "m-echo", "m-zulu", "m-charlie", "m-lima", "m-delta"];
function sid(sessionPosition: number): string {
  return sessionIds[sessionPosition - 1] as string;
}

/**
 * Opens the chat: the first read is the newest items read forward (oldest first), and the second,
 * after the floor, the newest items read backward (newest first), which gives the head cursor.
 */
function openWithHistory(harness: ReturnType<typeof createHarness>, reachedStart = false): void {
  harness.controller.setActive(true);
  const newest = harness.sent.at(-1);
  assert.deepEqual(newest?.request, { nodeId: "orbit", sessionId: "session-a", vendor: "claude", limit: 50, direction: "after" });
  newest?.settle(page([message(sid(2)), message(sid(3))], "after-3"));
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  const history = harness.sent.at(-1);
  assert.deepEqual(history?.request, { nodeId: "orbit", sessionId: "session-a", vendor: "claude", limit: 50, direction: "before" });
  history?.settle(page([message(sid(3)), message(sid(2))], "before-2", reachedStart));
}

void test("every poll asks for the items after the cursor the last forward page returned", () => {
  const harness = createHarness();
  openWithHistory(harness);
  harness.clock.advance(500);
  assert.equal(harness.sent.at(-1)?.request.cursor, "after-3");
  harness.sent.at(-1)?.settle(page([message(sid(4)), message(sid(5))], "after-5"));
  harness.clock.advance(1_000);
  assert.equal(harness.sent.at(-1)?.request.cursor, "after-5");
  harness.sent.at(-1)?.settle(page([message(sid(6))], "after-6"));
  assert.deepEqual(itemIds(harness.controller), [2, 3, 4, 5, 6].map(sid));
  assert.deepEqual(harness.controller.getState().gapsAfter, []);
});

void test("a history page that shares nothing with the first page is placed after it, marked, and bridged by older pages", () => {
  const harness = createHarness();
  harness.controller.setActive(true);
  harness.sent.at(-1)?.settle(page([message(sid(1)), message(sid(2))], "after-2"));
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  // More arrived between the two reads than one page holds: the history page starts at s6.
  harness.sent.at(-1)?.settle(page([message(sid(7)), message(sid(6))], "before-6", false));
  assert.deepEqual(itemIds(harness.controller), [1, 2, 6, 7].map(sid));
  assert.deepEqual(harness.controller.getState().gapsAfter, [sid(2)]);
  assert.equal(harness.controller.getState().fillingGaps, true);
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  const bridge = harness.sent.at(-1);
  assert.deepEqual({ direction: bridge?.request.direction, cursor: bridge?.request.cursor }, { direction: "before", cursor: "before-6" });
  bridge?.settle(page([message(sid(5)), message(sid(4))], "before-4", false));
  assert.deepEqual(itemIds(harness.controller), [1, 2, 4, 5, 6, 7].map(sid));
  assert.deepEqual(harness.controller.getState().gapsAfter, [sid(2)]);
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  harness.sent.at(-1)?.settle(page([message(sid(3)), message(sid(2))], "before-2", false));
  assert.deepEqual(itemIds(harness.controller), [1, 2, 3, 4, 5, 6, 7].map(sid));
  assert.deepEqual(harness.controller.getState().gapsAfter, []);
  assert.equal(harness.controller.getState().fillingGaps, false);
});

void test("a too-soon refusal shows no error and the next poll is served", () => {
  const harness = createHarness();
  openWithHistory(harness);
  harness.clock.advance(500);
  harness.sent.at(-1)?.settle({ kind: "refused", code: "too-soon", message: "read again in 500 ms" });
  assert.equal(harness.controller.getState().status, "ready");
  assert.equal(harness.controller.getState().failure, null);
  assert.equal(harness.controller.getState().connectionNote, null);
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS - 1);
  assert.equal(harness.sent.length, 3, "nothing is sent inside the floor");
  harness.clock.advance(1);
  assert.equal(harness.sent.length, 4);
  harness.sent.at(-1)?.settle(page([message(sid(4))], "after-4"));
  assert.deepEqual(itemIds(harness.controller), [2, 3, 4].map(sid));
  assert.equal(harness.controller.getState().failure, null);
});

void test("the poll runs while Chat is shown and stops on the Terminal side", () => {
  const harness = createHarness();
  openWithHistory(harness);
  harness.clock.advance(500);
  harness.sent.at(-1)?.settle(page([], "after-3"));
  assert.equal(harness.sent.length, 3);
  harness.controller.setActive(false);
  harness.clock.advance(60_000);
  assert.equal(harness.sent.length, 3, "no read while the terminal is shown");
  harness.controller.setActive(true);
  assert.equal(harness.sent.length, 4, "showing the chat again polls at once, the interval having passed");
  assert.equal(harness.sent.at(-1)?.request.cursor, "after-3");
});

void test("a reconnect resumes from the last cursor with nothing lost or doubled", () => {
  const harness = createHarness();
  const store = new ChatTranscriptStore();
  let readCount = 0;
  const wired: TranscriptReadRequest[] = [];
  const controller = createChatSessionController({
    nodeId: "orbit",
    sessionId: "session-a",
    vendor: "codex",
    clock: harness.clock,
    intervalMs: 1_000,
    readTranscript: (request, onSettle) => {
      readCount += 1;
      store.begin(`read-${String(readCount)}`, request, onSettle);
      wired.push(request);
      return `read-${String(readCount)}`;
    },
    abandonRead: (requestId) => store.abandon(requestId),
  });
  const answer = (requestIndex: number, items: readonly TranscriptItem[], cursor: string): void => {
    store.receive({
      type: "transcript.page",
      requestId: `read-${String(requestIndex)}`,
      nodeId: "orbit",
      sessionId: "session-a",
      items: [...items],
      cursor,
      reachedEnd: true,
    });
  };
  controller.setActive(true);
  answer(1, [message(sid(1), 1, "you"), message(sid(2))], "after-2");
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  answer(2, [message(sid(2)), message(sid(1), 1, "you")], "before-1");
  harness.clock.advance(500);
  assert.equal(wired.at(-1)?.cursor, "after-2");
  store.markConnectionLost();
  assert.equal(controller.getState().connectionNote, "the connection closed before the machine answered");
  harness.clock.advance(1_000);
  assert.equal(wired.at(-1)?.cursor, "after-2", "the read after the reconnect resumes from the same cursor");
  answer(4, [message(sid(2), 2), message(sid(3))], "after-3");
  assert.deepEqual(controller.getState().items.map((item) => `${item.itemId}@${String(item.revision)}`), [
    `${sid(1)}@1`,
    `${sid(2)}@2`,
    `${sid(3)}@1`,
  ]);
  assert.equal(controller.getState().connectionNote, null);
});

void test("an older page is asked for with the head cursor and lands above what was shown", () => {
  const harness = createHarness();
  openWithHistory(harness);
  harness.controller.loadOlder();
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  const older = harness.sent.at(-1);
  assert.deepEqual({ direction: older?.request.direction, cursor: older?.request.cursor }, { direction: "before", cursor: "before-2" });
  assert.equal(harness.controller.getState().loadingOlder, true);
  older?.settle(page([message(sid(1), 1, "you")], "before-1", true));
  assert.deepEqual(itemIds(harness.controller), [1, 2, 3].map(sid));
  assert.equal(harness.controller.getState().reachedStart, true);
  assert.equal(harness.controller.getState().loadingOlder, false);
});

void test("one request for older messages reads one page, however many polls follow", () => {
  const harness = createHarness();
  openWithHistory(harness);
  harness.controller.loadOlder();
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  harness.sent.at(-1)?.settle(page([message(sid(1), 1, "you")], "before-1", false));
  assert.deepEqual([harness.controller.getState().gapsAfter, harness.controller.getState().reachedStart], [[], false]);
  for (let poll = 0; poll < 4; poll += 1) {
    harness.clock.advance(1_000);
    harness.sent.at(-1)?.settle(page([], "after-3"));
  }
  assert.deepEqual(harness.sent.slice(3).map(({ request }) => request.cursor), ["after-3", "after-3", "after-3", "after-3"]);
});

void test("a stale cursor pages the session again from the newest items, in order, keeping the shown items until they land", () => {
  const harness = createHarness();
  openWithHistory(harness);
  harness.clock.advance(500);
  harness.sent.at(-1)?.settle({
    kind: "refused",
    code: "transcript-refused",
    transcriptRefusal: "cursor-stale",
    message: "the session file changed",
  });
  assert.equal(harness.controller.getState().failure, null);
  assert.deepEqual(itemIds(harness.controller), [2, 3].map(sid));
  assert.equal(harness.controller.getState().status, "ready");
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  assert.deepEqual({ direction: harness.sent.at(-1)?.request.direction, cursor: harness.sent.at(-1)?.request.cursor }, { direction: "after", cursor: undefined });
  harness.sent.at(-1)?.settle(page([message(sid(4)), message(sid(5))], "after-5"));
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  harness.sent.at(-1)?.settle(page([message(sid(5)), message(sid(4))], "before-4", false));
  assert.deepEqual(itemIds(harness.controller), [4, 5].map(sid));
});

void test("a refused opening read fails the chat with the machine's reason and stops polling until Try again, which reads in order again", () => {
  const harness = createHarness();
  harness.controller.setActive(true);
  harness.sent.at(-1)?.settle({
    kind: "refused",
    code: "transcript-refused",
    transcriptRefusal: "vendor-unsupported",
    message: "no reader for this vendor",
  });
  assert.equal(harness.controller.getState().status, "failed");
  assert.equal(harness.controller.getState().failure?.transcriptRefusal, "vendor-unsupported");
  harness.clock.advance(30_000);
  assert.equal(harness.sent.length, 1);
  harness.controller.retry();
  assert.deepEqual({ direction: harness.sent.at(-1)?.request.direction, cursor: harness.sent.at(-1)?.request.cursor }, { direction: "after", cursor: undefined });
  harness.sent.at(-1)?.settle(page([message(sid(5)), message(sid(6))], "after-6"));
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  harness.sent.at(-1)?.settle(page([message(sid(6)), message(sid(5)), message(sid(4))], "before-4", false));
  assert.deepEqual(itemIds(harness.controller), [4, 5, 6].map(sid));
  assert.deepEqual(harness.controller.getState().gapsAfter, []);
});

void test("a machine without the transcript capability names itself and the reason, and opens no read", () => {
  const agent = { agentKind: "claude" as const, machine: "orbit", sessionId: "session-a" };
  const availability = chatAvailability(agent, { machine: "orbit", feed: "live", since: null, actionCapabilities: ["pane.read"] });
  assert.equal(availability.kind, "unavailable");
  assert.match(availability.kind === "unavailable" ? availability.reason : "", /orbit/u);
  assert.match(availability.kind === "unavailable" ? availability.reason : "", /does not serve conversations/u);
  assert.deepEqual(
    chatAvailability(agent, { machine: "orbit", feed: "live", since: null, actionCapabilities: ["transcript.read"] }),
    { kind: "available", vendor: "claude", sessionId: "session-a" },
  );
  assert.deepEqual(
    chatAvailability({ ...agent, agentKind: "codex", sessionId: null }, {
      machine: "orbit",
      feed: "live",
      since: null,
      actionCapabilities: ["transcript.read"],
    }),
    { kind: "available", vendor: "codex", sessionId: null },
  );
  assert.deepEqual(
    chatAvailability({ ...agent, agentKind: "gemini" }, {
      machine: "orbit",
      feed: "live",
      since: null,
      actionCapabilities: ["transcript.read"],
    }),
    { kind: "available", vendor: "gemini", sessionId: "session-a" },
  );
  assert.equal(
    chatAvailability({ ...agent, agentKind: "gemini", sessionId: null }, {
      machine: "orbit",
      feed: "live",
      since: null,
      actionCapabilities: ["transcript.read"],
    }).kind,
    "unavailable",
  );
  assert.deepEqual(
    chatAvailability({ ...agent, agentKind: "muse" }, {
      machine: "orbit",
      feed: "live",
      since: null,
      actionCapabilities: ["transcript.read"],
    }),
    { kind: "available", vendor: "muse", sessionId: "session-a" },
  );
});

void test("chat explains a held feed and then the confirmed loss", () => {
  const agent = { agentKind: "claude" as const, machine: "orbit", sessionId: "session-a" };
  assert.deepEqual(chatAvailability(agent, { machine: "orbit", feed: "live", since: null, reason: "Reconnecting to orbit." }),
    { kind: "unavailable", reason: "Reconnecting to orbit." });
  assert.deepEqual(chatAvailability(agent, { machine: "orbit", feed: "unreachable", since: "now" }),
    { kind: "unavailable", reason: "Chat unavailable: the feed from orbit is unreachable." });
});

void test("chat stays available while only the daemon feed reconnects", () => {
  const agent = { agentKind: "claude" as const, machine: "orbit", sessionId: "session-a" };
  const status = parseServerMessage({
    type: "agent.feed.status", nodeId: "orbit", status: "feed-available",
    reason: "Reconnecting to orbit.", actionCapabilities: ["pane.input", "transcript.read"] });
  assert.equal(status.type, "agent.feed.status");
  assert.deepEqual(chatAvailability(agent, { machine: "orbit", feed: "live", since: null,
    ...(status.reason === undefined ? {} : { reason: status.reason }),
    ...(status.actionCapabilities === undefined ? {} : { actionCapabilities: status.actionCapabilities }) }),
  { kind: "available", vendor: "claude", sessionId: "session-a" });
});

void test("a read that is never answered settles as unanswered at its deadline, shows the note, and the next poll retries from the same cursor", () => {
  const harness = createHarness();
  openWithHistory(harness);
  harness.clock.advance(500);
  const lost = harness.sent.at(-1);
  assert.equal(lost?.request.cursor, "after-3");
  harness.clock.advance(TRANSCRIPT_READ_DEADLINE_MS - 1);
  assert.equal(harness.controller.getState().connectionNote, null);
  assert.equal(harness.sent.length, 3, "no second read while the first is pending");
  harness.clock.advance(1);
  assert.match(harness.controller.getState().connectionNote ?? "", /did not answer/u);
  harness.clock.advance(1_000);
  assert.equal(harness.sent.length, 4);
  assert.equal(harness.sent.at(-1)?.request.cursor, "after-3");
  harness.sent.at(-1)?.settle(page([message(sid(4))], "after-4"));
  lost?.settle(page([message(sid(9))], "after-9"));
  assert.deepEqual(itemIds(harness.controller), [2, 3, 4].map(sid), "a late answer to the abandoned read is ignored");
  assert.equal(harness.controller.getState().connectionNote, null);
});


const TOO_SOON: TranscriptReadOutcome = { kind: "refused", code: "too-soon", message: "read again in 500 ms" };

void test("an older page the operator asked for and refused as too soon is asked for again after the floor", () => {
  const harness = createHarness();
  openWithHistory(harness);
  harness.controller.loadOlder();
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  const older = harness.sent.at(-1);
  assert.deepEqual({ direction: older?.request.direction, cursor: older?.request.cursor }, { direction: "before", cursor: "before-2" });
  older?.settle(TOO_SOON);
  const reads = harness.sent.length;
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  const again = harness.sent.at(-1);
  assert.equal(harness.sent.length, reads + 1, "the floor only delays the older page");
  assert.deepEqual({ direction: again?.request.direction, cursor: again?.request.cursor }, { direction: "before", cursor: "before-2" });
  again?.settle(page([message(sid(1), 1, "you")], "before-1", true));
  assert.deepEqual(itemIds(harness.controller), [1, 2, 3].map(sid));
});

void test("newest, history, older and poll reads keep a split turn at both page edges whole and in order", () => {
  // Each turn is three pieces oldest first, as a forward page carries them; a backward page reverses them.
  const split = (turnId: string) => [turnId, `${turnId}#b`, `${turnId}#c`];
  const forward = (...ids: readonly string[]) => ids.map((itemId) => message(itemId));
  const backward = (...ids: readonly string[]) => forward(...ids).toReversed();
  const harness = createHarness();
  const linked = (expected: readonly string[]) => {
    const { gapsAfter, unlinkedAfter } = harness.controller.getState();
    assert.deepEqual([itemIds(harness.controller), gapsAfter, unlinkedAfter], [expected, [], []]);
  };
  const newest = [...split("t2"), "m", ...split("t3")];
  harness.controller.setActive(true);
  harness.sent.at(-1)?.settle(page(forward(...newest), "after-t3"));
  linked(newest);
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  harness.sent.at(-1)?.settle(page(backward(...newest), "before-t2", false));
  linked(newest);
  harness.controller.loadOlder();
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  harness.sent.at(-1)?.settle(page(backward(...split("t0"), "n", ...split("t1")), "before-t0", true));
  const older = [...split("t0"), "n", ...split("t1"), ...newest];
  linked(older);
  harness.clock.advance(1_000);
  harness.sent.at(-1)?.settle(page(forward(...split("t3"), ...split("t4")), "after-t4"));
  linked([...older, ...split("t4")]);
});

void test("a newest page without a list takes the waiting away", () => {
  const harness = createHarness();
  harness.controller.setActive(true);
  harness.sent.at(-1)?.settle({ kind: "page", items: [], cursor: "c", reachedEnd: true, waiting: ["send-a"] });
  harness.clock.advance(60_000);
  harness.sent.at(-1)?.settle({ kind: "page", items: [], cursor: "c", reachedEnd: true });
  assert.equal(harness.controller.getState().waiting, undefined);
});

void test("a chat read again from nothing forgets what was waiting", () => {
  const harness = createHarness();
  harness.controller.setActive(true);
  harness.sent.at(-1)?.settle({ kind: "page", items: [], cursor: "c", reachedEnd: true, waiting: ["send-a"] });
  assert.deepEqual(harness.controller.getState().waiting, ["send-a"]);
  harness.clock.advance(60_000);
  harness.sent.at(-1)?.settle({ kind: "refused", code: "transcript-refused", transcriptRefusal: "cursor-stale", message: "the session file changed" });
  assert.equal(harness.controller.getState().waiting, undefined);
});

void test("a lost first read is asked again after two seconds, the second answer wins, and a late first answer changes nothing", () => {
  const harness = createHarness();
  harness.controller.setActive(true);
  assert.equal(harness.sent.length, 1);
  harness.clock.advance(FIRST_READ_RETRY_DELAY_MS - 1);
  assert.equal(harness.sent.length, 1);
  harness.clock.advance(1);
  assert.equal(harness.sent.length, 2);
  harness.clock.advance(TRANSCRIPT_READ_DEADLINE_MS - FIRST_READ_RETRY_DELAY_MS - 1);
  assert.equal(harness.sent.length, 2, "at most one extra request is sent for the same page");
  harness.sent[1]?.settle(page([message(sid(2))], "after-2"));
  assert.deepEqual(harness.abandoned, ["read-1"], "losing first read is abandoned");
  assert.equal(harness.controller.getState().status, "ready");
  assert.deepEqual(itemIds(harness.controller), [sid(2)]);
  harness.sent[0]?.settle(page([message(sid(9))], "after-9"));
  assert.deepEqual(itemIds(harness.controller), [sid(2)], "a late first answer changes nothing");
});

void test("a slow first read sends at most one extra request, the first answer wins, and a late second answer changes nothing", () => {
  const harness = createHarness();
  harness.controller.setActive(true);
  harness.clock.advance(FIRST_READ_RETRY_DELAY_MS);
  assert.equal(harness.sent.length, 2);
  harness.sent[0]?.settle(page([message(sid(1))], "after-1"));
  assert.deepEqual(harness.abandoned, ["read-2"], "losing hedge read is abandoned");
  assert.equal(harness.controller.getState().status, "ready");
  assert.deepEqual(itemIds(harness.controller), [sid(1)]);
  harness.sent[1]?.settle(page([message(sid(9))], "after-9"));
  assert.deepEqual(itemIds(harness.controller), [sid(1)], "a late second answer changes nothing");
});

void test("a too-soon refusal of the second first-read request does not end the first", () => {
  const harness = createHarness();
  harness.controller.setActive(true);
  harness.clock.advance(FIRST_READ_RETRY_DELAY_MS);
  harness.sent[1]?.settle(TOO_SOON);
  assert.equal(harness.controller.getState().status, "loading");
  assert.equal(harness.controller.getState().connectionNote, null);
  harness.sent[0]?.settle(page([message(sid(3))], "after-3"));
  assert.equal(harness.controller.getState().status, "ready");
  assert.deepEqual(itemIds(harness.controller), [sid(3)]);
});

void test("stopping a background opening read abandons it and opening an in-flight background read arms the hedge", () => {
  const { clock, sent, abandoned, controller } = createHarness();
  controller.setBackgroundIntervalMs(30_000);
  assert.equal(sent.length, 1);
  controller.setBackgroundIntervalMs(null);
  assert.deepEqual(abandoned, ["read-1"], "pausing an unviewed background read cancels it");
  controller.setBackgroundIntervalMs(30_000);
  clock.advance(FIRST_READ_RETRY_DELAY_MS + 500);
  assert.equal(sent.length, 2, "inactive background read sends no hedge");
  controller.setActive(true);
  clock.advance(0);
  assert.equal(sent.length, 3, "opening an in-flight background read arms the hedge");
});

void test("reopening a chat whose poll has not reached the end reads the newest page and keeps old items until it lands", () => {
  const harness = createHarness();
  openWithHistory(harness);
  harness.controller.setActive(false);
  harness.clock.advance(60_000);
  harness.controller.setActive(true);
  harness.sent.at(-1)?.settle(page([message(sid(4))], "after-4", false));
  harness.clock.advance(1_000);
  assert.equal(harness.sent.at(-1)?.request.cursor, "after-4", "short absence keeps paging forward");
  harness.controller.setActive(false);
  harness.clock.advance(5 * 60 * 1_000);
  harness.controller.setActive(true);
  assert.equal(harness.sent.at(-1)?.request.cursor, "after-4");
  harness.sent.at(-1)?.settle(page([message(sid(5))], "after-5", false));
  assert.deepEqual(itemIds(harness.controller), [2, 3, 4, 5].map(sid), "poll page is shown before newest lands");
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  assert.deepEqual({ direction: harness.sent.at(-1)?.request.direction, cursor: harness.sent.at(-1)?.request.cursor }, { direction: "after", cursor: undefined });
  harness.sent.at(-1)?.settle(page([message(sid(9)), message(sid(10))], "after-10", true));
  assert.deepEqual(itemIds(harness.controller), [9, 10].map(sid));
});

void test("leaving an orchestrator chat during the first read clears the two-second timer", () => {
  const harness = createHarness();
  harness.controller.setBackgroundIntervalMs(30_000);
  harness.controller.setActive(true);
  assert.equal(harness.sent.length, 1);
  assert.equal(harness.clock.pendingTasks, 2, "deadline and hedge timers scheduled");
  harness.controller.setActive(false);
  assert.equal(harness.clock.pendingTasks, 1, "only deadline timer remains after leaving");
  harness.clock.advance(FIRST_READ_RETRY_DELAY_MS + 500);
  assert.equal(harness.sent.length, 1, "no hedge fires after leaving the orchestrator chat");
});

void test("reopening after five minutes when the first page was empty jumps straight to the newest page", () => {
  const harness = createHarness();
  harness.controller.setActive(true);
  harness.sent.at(-1)?.settle(page([], "empty-after"));
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  harness.sent.at(-1)?.settle(page([message(sid(1))], "before-1", true));
  harness.controller.setActive(false);
  harness.clock.advance(5 * 60 * 1_000);
  harness.controller.setActive(true);
  assert.equal(harness.sent.at(-1)?.request.cursor, "empty-after");
  harness.sent.at(-1)?.settle(page([message(sid(2))], "after-2", false));
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  assert.deepEqual(
    { direction: harness.sent.at(-1)?.request.direction, cursor: harness.sent.at(-1)?.request.cursor },
    { direction: "after", cursor: undefined },
    "jumps straight to newest instead of reading backlog or rejoining",
  );
  harness.sent.at(-1)?.settle(page([message(sid(9))], "after-9", true));
  assert.deepEqual(itemIds(harness.controller), [sid(9)]);
});
