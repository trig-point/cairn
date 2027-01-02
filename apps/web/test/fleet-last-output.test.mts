import assert from "node:assert/strict";
import test from "node:test";

import { ChatTranscriptStore, type TranscriptReadOutcome, type TranscriptReadRequest } from "../src/features/chat/index.ts";
import {
  LAST_OUTPUT_MAX_PAGES,
  LAST_OUTPUT_READ_FLOOR_MS,
  LAST_OUTPUT_REFRESH_MS,
  LastOutputStore,
  lastAgentLine,
} from "../src/features/fleet/lastOutput.ts";
import {
  SteppedClock,
  agentItem,
  page,
  row,
  targetOf,
  toolItem,
  watchRow,
  youItem,
} from "./support/transcript-test-support.mts";

interface SentRead {
  readonly request: TranscriptReadRequest;
  readonly settle: (outcome: TranscriptReadOutcome) => void;
}

function harness() {
  const clock = new SteppedClock();
  const sent: SentRead[] = [];
  const store = new LastOutputStore({
    clock,
    transport: {
      store: new ChatTranscriptStore(),
      readTranscript: (request, onSettle) => {
        sent.push({ request, settle: onSettle });
        return `read-${String(sent.length)}`;
      },
    },
  });
  return { clock, sent, store };
}

// A page read backward runs newest first, so every fixture lists the newest item first.
void test("the line is the last non-blank line of the newest agent message, not a later prompt or tool call", () => {
  assert.deepEqual(lastAgentLine([
    youItem("what now?"),
    toolItem(),
    agentItem("Dispatched the lane.\n\nWatching   its status file.\n\n", "agent-1"),
    agentItem("older reply", "agent-0"),
  ]), { kind: "line", text: "Watching its status file." });
});

void test("a watched row reads its newest transcript page once and shows the agent's last line", () => {
  const { sent, store } = harness();
  const agent = row();
  watchRow(store, agent);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0]?.request, {
    nodeId: "mac",
    sessionId: "session-a",
    vendor: "claude",
    direction: "before",
    limit: 20,
  });
  sent[0]?.settle(page([agentItem("Premise probe done.")]));
  assert.deepEqual(store.reading(targetOf(agent).key), { kind: "line", text: "Premise probe done." });
});

void test("a failed read shows unavailable, and an agent with no output shows nothing", () => {
  const { sent, store } = harness();
  const refused = row({ sessionId: "refused" });
  const lost = row({ sessionId: "lost" });
  const notSent = row({ sessionId: "not-sent" });
  const empty = row({ sessionId: "empty" });
  for (const agent of [refused, lost, notSent, empty]) {
    watchRow(store, agent);
  }
  sent[0]?.settle({ kind: "refused", code: "not-found", message: "no transcript" });
  sent[1]?.settle({ kind: "no-answer", reason: "the connection closed" });
  sent[2]?.settle({ kind: "not-sent", reason: "the socket was not ready" });
  sent[3]?.settle(page([youItem("start")]));
  assert.deepEqual(store.reading(targetOf(refused).key), { kind: "unavailable" });
  assert.deepEqual(store.reading(targetOf(lost).key), { kind: "unavailable" });
  assert.deepEqual(store.reading(targetOf(notSent).key), { kind: "unavailable" });
  assert.deepEqual(store.reading(targetOf(empty).key), { kind: "none" });
});

void test("a page of tool calls follows the cursor back, up to the page cap, and a capped scan shows nothing new", () => {
  const { clock, sent, store } = harness();
  const agent = row();
  watchRow(store, agent);
  sent[0]?.settle(page([toolItem()], false, "cursor-2"));
  clock.advance(LAST_OUTPUT_READ_FLOOR_MS);
  assert.equal(sent[1]?.request.cursor, "cursor-2");
  sent[1]?.settle(page([agentItem("Found it two pages back."), toolItem()], false, "cursor-3"));
  assert.equal(sent.length, 2);
  assert.deepEqual(store.reading(targetOf(agent).key), { kind: "line", text: "Found it two pages back." });

  const deep = row({ sessionId: "deep" });
  watchRow(store, deep);
  for (let pageNumber = 1; pageNumber <= LAST_OUTPUT_MAX_PAGES; pageNumber += 1) {
    sent.at(-1)?.settle(page([toolItem()], false, `deep-${String(pageNumber)}`));
    clock.advance(LAST_OUTPUT_READ_FLOOR_MS);
  }
  assert.equal(sent.filter((read) => read.request.sessionId === "deep").length, LAST_OUTPUT_MAX_PAGES);
  assert.equal(store.reading(targetOf(deep).key), undefined, "the cap does not show the transcript has no agent message");
});

void test("a visible working row reads again every 30 s, and not sooner", () => {
  const { clock, sent, store } = harness();
  const agent = row({ assignment: "working", liveness: "live" });
  watchRow(store, agent);
  sent[0]?.settle(page([agentItem("Running the suite.")]));
  clock.advance(LAST_OUTPUT_REFRESH_MS - 1);
  assert.equal(sent.length, 1);
  clock.advance(1);
  assert.equal(sent.length, 2);
  sent[1]?.settle(page([agentItem("412 of 2052 passed.")]));
  assert.deepEqual(store.reading(targetOf(agent).key), { kind: "line", text: "412 of 2052 passed." });
  clock.advance(LAST_OUTPUT_REFRESH_MS);
  assert.equal(sent.length, 3);
});

void test("a last-output read checks live permission when the timer fires", () => {
  const { clock, sent, store } = harness();
  const agent = row({ assignment: "working", liveness: "live" });
  let canRead = true;
  const unwatch = store.watch(targetOf(agent), "working", true, () => canRead);
  sent[0]?.settle(page([agentItem("Still visible.")]));
  canRead = false; clock.advance(LAST_OUTPUT_REFRESH_MS);
  assert.equal(sent.length, 1);
  assert.deepEqual(store.reading(targetOf(agent).key), { kind: "line", text: "Still visible." });
  unwatch(); canRead = true; store.watch(targetOf(agent), "working", true, () => canRead);
  assert.equal(sent.length, 2);
  canRead = false; sent[1]?.settle(page([agentItem("Late reply.")]));
  assert.deepEqual(store.reading(targetOf(agent).key), { kind: "line", text: "Still visible." });
});

void test("a reply to a scrolled-away row is shown when the row returns", () => {
  const { sent, store } = harness();
  const agent = row({ assignment: "working", liveness: "live" });
  const unwatch = store.watch(targetOf(agent), "working", true);
  unwatch();
  sent[0]?.settle(page([agentItem("Finished while off screen.")]));
  store.watch(targetOf(agent), "working", true);
  assert.deepEqual(store.reading(targetOf(agent).key), { kind: "line", text: "Finished while off screen." });
  assert.equal(sent.length, 1);
});

void test("a reply after the connection drops is not kept for a scrolled-away row", () => {
  const { clock, sent, store } = harness();
  const agent = row({ assignment: "working", liveness: "live" });
  let connected = true;
  const unwatch = store.watch(targetOf(agent), "working", true, () => connected);
  unwatch(); connected = false;
  sent[0]?.settle(page([agentItem("Outdated output.")]));
  connected = true;
  store.watch(targetOf(agent), "working", true, () => connected);
  clock.advance(LAST_OUTPUT_READ_FLOOR_MS);
  assert.equal(store.reading(targetOf(agent).key), undefined);
  assert.equal(sent.length, 2);
});

void test("a paged read continues after its row leaves the screen", () => {
  const { clock, sent, store } = harness();
  const agent = row({ assignment: "working", liveness: "live" });
  const unwatch = store.watch(targetOf(agent), "working", true);
  sent[0]?.settle(page([toolItem()], false, "older"));
  unwatch();
  clock.advance(LAST_OUTPUT_READ_FLOOR_MS);
  assert.equal(sent[1]?.request.cursor, "older");
  sent[1]?.settle(page([agentItem("Earlier output.")]));
  store.watch(targetOf(agent), "working", true);
  assert.deepEqual(store.reading(targetOf(agent).key), { kind: "line", text: "Earlier output." });
  assert.equal(sent.length, 2);
});

void test("a scrolled-away paged read sends no next page after the connection drops", () => {
  const { clock, sent, store } = harness();
  const agent = row({ assignment: "working", liveness: "live" });
  let connected = true;
  const unwatch = store.watch(targetOf(agent), "working", true, () => connected);
  sent[0]?.settle(page([toolItem()], false, "older"));
  unwatch(); connected = false;
  clock.advance(LAST_OUTPUT_READ_FLOOR_MS);
  assert.equal(sent.length, 1);
});
