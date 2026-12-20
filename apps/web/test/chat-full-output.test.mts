import assert from "node:assert/strict";
import test from "node:test";

import { PROTOCOL_VERSION_MIN, type ServerMessage } from "@cairn/contract";

import { fullOutputAvailability } from "../src/features/chat/availability.ts";
import {
  createFullOutputReader,
  type FullOutputAvailability,
  type FullOutputReaderOptions,
  type FullOutputState,
} from "../src/features/chat/fullOutput.ts";
import {
  ChatTranscriptStore,
  type TranscriptItemReadOutcome,
  type TranscriptItemReadRequest,
} from "../src/features/chat/transport.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

type ItemSettle = (outcome: TranscriptItemReadOutcome) => void;

interface ScriptedMachine {
  readonly reads: TranscriptItemReadRequest[];
  readonly settlers: ItemSettle[];
  readonly abandoned: string[];
  readonly options: FullOutputReaderOptions;
}

const baseRequest = { nodeId: "orbit", sessionId: "session-a", vendor: "claude", itemId: "tool-7" } as const;

function scriptedMachine(overrides: Partial<FullOutputReaderOptions> = {}): ScriptedMachine {
  const reads: TranscriptItemReadRequest[] = [];
  const settlers: ItemSettle[] = [];
  const abandoned: string[] = [];
  return {
    reads,
    settlers,
    abandoned,
    options: {
      request: baseRequest,
      machine: "orbit",
      availability: { kind: "available" },
      currentSession: true,
      readItem: (request, onSettle) => {
        reads.push(request);
        settlers.push(onSettle);
        return `item-read-${String(reads.length)}`;
      },
      abandonRead: (requestId) => abandoned.push(requestId),
      ...overrides,
    },
  };
}

function chunk(text: string, nextOffset: number, totalBytes: number, last: boolean): TranscriptItemReadOutcome {
  return { kind: "chunk", text, nextOffset, totalBytes, last };
}

function bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** Splits a text into chunks at character boundaries, each at most `limit` bytes. */
function chunksOf(text: string, limit: number): TranscriptItemReadOutcome[] {
  const totalBytes = bytes(text);
  const chunks: TranscriptItemReadOutcome[] = [];
  let current = "";
  let offset = 0;
  for (const character of text) {
    if (bytes(current + character) > limit) {
      offset += bytes(current);
      chunks.push(chunk(current, offset, totalBytes, false));
      current = "";
    }
    current += character;
  }
  offset += bytes(current);
  chunks.push(chunk(current, offset, totalBytes, true));
  return chunks;
}

function assertUnavailable(state: FullOutputState, reasonPattern: RegExp): void {
  assert.equal(state.kind, "unavailable", `expected unavailable, got ${JSON.stringify(state)}`);
  assert.match(state.kind === "unavailable" ? state.reason : "", reasonPattern);
}

void test("asking for full output reads every chunk in offset order from 0 and shows the reassembled whole", () => {
  const whole = `${"build line ✓ with a multi-byte mark\n".repeat(900)}done`;
  const chunks = chunksOf(whole, 4_096);
  assert.ok(chunks.length > 3, "the fixture spans several chunks");
  const machine = scriptedMachine();
  const reader = createFullOutputReader(machine.options);
  reader.start();
  for (const [index, reply] of chunks.entries()) {
    assert.equal(machine.reads.length, index + 1, "one chunk is read at a time");
    machine.settlers[index]?.(reply);
  }
  assert.deepEqual(machine.reads.map((request) => request.offset), [0, ...chunks.slice(0, -1).map((reply) => (reply as { nextOffset: number }).nextOffset)]);
  assert.deepEqual(machine.reads[0], { ...baseRequest, offset: 0 });
  assert.deepEqual(reader.getState(), { kind: "whole", text: whole, totalBytes: bytes(whole) });
});

void test("full output is available only where the machine advertises transcript.item.read", () => {
  const unavailable: FullOutputAvailability = { kind: "unavailable", reason: "the connector on orbit does not serve full output" };
  assert.deepEqual(fullOutputAvailability("orbit", { machine: "orbit", feed: "live", since: null, actionCapabilities: ["transcript.read"] }), unavailable);
  assert.deepEqual(fullOutputAvailability("orbit", { machine: "orbit", feed: "live", since: null }), unavailable);
  assert.deepEqual(fullOutputAvailability("orbit", undefined), unavailable);
  assert.deepEqual(fullOutputAvailability("orbit", {
    machine: "orbit",
    feed: "live",
    since: null,
    actionCapabilities: ["transcript.read", "transcript.item.read"],
  }), { kind: "available" });
});

// Stop conditions: each must end the read as unavailable, never as a whole built from what arrived.
const stopConditions: readonly {
  readonly name: string;
  readonly replies: readonly TranscriptItemReadOutcome[];
  readonly reason: RegExp;
}[] = [
  {
    name: "a reply is an error",
    replies: [chunk("abcd", 4, 8, false), { kind: "refused", code: "machine-not-connected", message: "The machine is not connected: stale-leg." }],
    reason: /^the read stopped after 4 of 8 bytes: orbit is not connected$/u,
  },
  {
    name: "a reply is a typed refusal",
    replies: [chunk("abcd", 4, 8, false), { kind: "refused", code: "transcript-refused", transcriptRefusal: "output-unavailable", message: "refused" }],
    reason: /^the read stopped after 4 of 8 bytes: orbit has no whole output for this call/u,
  },
  {
    name: "nextOffset does not move forward past the chunk just read",
    replies: [chunk("abcd", 4, 8, false), chunk("", 4, 8, false)],
    reason: /next offset did not move past byte 4/u,
  },
  {
    name: "nextOffset goes backwards",
    replies: [chunk("abcd", 4, 8, false), chunk("ab", 2, 8, false)],
    reason: /next offset did not move past byte 4/u,
  },
  {
    name: "nextOffset passes totalBytes",
    replies: [chunk("abcd", 4, 8, false), chunk("efghij", 10, 8, true)],
    reason: /pointed past the end of the output, at byte 10/u,
  },
  {
    name: "totalBytes changes between chunks",
    replies: [chunk("abcd", 4, 8, false), chunk("efgh", 8, 12, false)],
    reason: /changed size from 8 to 12 bytes/u,
  },
  {
    name: "the reassembled byte count at last differs from totalBytes",
    replies: [chunk("abcd", 4, 8, false), chunk("ef", 8, 8, true)],
    reason: /chunks came to 6 bytes, not the 8 the machine reported/u,
  },
  {
    name: "a first chunk claims to be last short of totalBytes",
    replies: [chunk("abcd", 8, 8, true)],
    reason: /chunks came to 4 bytes, not the 8/u,
  },
  {
    name: "the connection is lost mid-read",
    replies: [chunk("abcd", 4, 8, false), { kind: "no-answer", reason: "the connection closed before the machine answered" }],
    reason: /^the read stopped after 4 of 8 bytes: the connection closed before the machine answered$/u,
  },
];

for (const condition of stopConditions) {
  void test(`a failed chunk shows the failure, never a truncated output presented as whole: ${condition.name}`, () => {
    const machine = scriptedMachine();
    const reader = createFullOutputReader(machine.options);
    reader.start();
    for (const [index, reply] of condition.replies.entries()) {
      machine.settlers[index]?.(reply);
    }
    assert.equal(machine.reads.length, condition.replies.length, "no chunk is read after the stop");
    assertUnavailable(reader.getState(), condition.reason);
  });
}

// Refusals to the first chunk: each maps to a plain reason, and none repeats a path or session.

void test("disposing a reader mid-read abandons its pending chunk and ignores a late reply", () => {
  const machine = scriptedMachine();
  const reader = createFullOutputReader(machine.options);
  const seen: FullOutputState[] = [];
  reader.subscribe(() => seen.push(reader.getState()));
  reader.start();
  machine.settlers[0]?.(chunk("abcd", 4, 8, false));
  reader.dispose();
  assert.deepEqual(machine.abandoned, ["item-read-2"]);
  const before = seen.length;
  machine.settlers[1]?.(chunk("efgh", 8, 8, true));
  assert.equal(seen.length, before, "nothing changed after dispose");
  assert.equal(machine.reads.length, 2);
});

// The store and the socket bridge.

interface BridgeFixture {
  readonly bridge: ReturnType<typeof createLiveFleetSocketBridge>;
  readonly sentPayloads: string[];
  readonly store: ChatTranscriptStore;
  deliver(message: ServerMessage | Record<string, unknown>): void;
  hello(protocolVersion: number): void;
}

function bridgeFixture(): BridgeFixture {
  const sentPayloads: string[] = [];
  const store = new ChatTranscriptStore();
  const bridge = createLiveFleetSocketBridge(
    new LiveFleetSource(),
    {
      sendRef: { current: (payload: string): boolean => { sentPayloads.push(payload); return true; } },
      closeForReconnectRef: { current: (): void => undefined },
    },
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    store,
  );
  const deliver = (message: ServerMessage | Record<string, unknown>): void => {
    bridge.callbacks.onMessage(new MessageEvent("message", { data: JSON.stringify(message) }));
  };
  return {
    bridge,
    sentPayloads,
    store,
    deliver,
    hello: (protocolVersion) => {
      bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
      const hello = JSON.parse(sentPayloads.at(-1) ?? "null") as { type: string; requestId: string };
      assert.equal(hello.type, "hello");
      deliver({
        type: "hello.ack",
        requestId: hello.requestId,
        protocolVersion,
        protocolVersions: { min: PROTOCOL_VERSION_MIN, max: protocolVersion },
        capabilities: [],
        ownerId: "owner-test",
        nodeId: "orbit",
      });
    },
  };
}

const itemRequest: TranscriptItemReadRequest = { ...baseRequest, offset: 0 };

void test("an item read goes out as transcript.item.read and its chunk settles only that read", () => {
  const fixture = bridgeFixture();
  fixture.hello(PROTOCOL_VERSION_MIN);
  const outcomes: TranscriptItemReadOutcome[] = [];
  const requestId = fixture.bridge.readTranscriptItem(itemRequest, (outcome) => outcomes.push(outcome));
  const sent = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as Record<string, unknown>;
  assert.deepEqual(sent, { type: "transcript.item.read", requestId, ...itemRequest });
  fixture.deliver({
    type: "transcript.item.chunk",
    requestId: requestId as string,
    nodeId: "orbit",
    sessionId: "session-a",
    itemId: "tool-7",
    text: "whole",
    nextOffset: 5,
    totalBytes: 5,
    last: true,
  });
  assert.deepEqual(outcomes, [{ kind: "chunk", text: "whole", nextOffset: 5, totalBytes: 5, last: true }]);
  assert.equal(fixture.store.pendingCount, 0);
});

void test("an item read's refusal settles with its typed code, and a lost connection settles it unanswered", () => {
  const fixture = bridgeFixture();
  fixture.hello(PROTOCOL_VERSION_MIN);
  const outcomes: TranscriptItemReadOutcome[] = [];
  const requestId = fixture.bridge.readTranscriptItem(itemRequest, (outcome) => outcomes.push(outcome));
  fixture.deliver({
    type: "error",
    requestId: requestId as string,
    code: "transcript-refused",
    transcriptRefusal: "output-unavailable",
    message: "The machine's transcript reader refused the output read: output-unavailable.",
  });
  assert.deepEqual(outcomes, [{
    kind: "refused",
    code: "transcript-refused",
    transcriptRefusal: "output-unavailable",
    message: "The machine's transcript reader refused the output read: output-unavailable.",
  }]);
  fixture.bridge.readTranscriptItem(itemRequest, (outcome) => outcomes.push(outcome));
  fixture.bridge.callbacks.onClose({} as CloseEvent);
  assert.equal(outcomes[1]?.kind, "no-answer");
});
