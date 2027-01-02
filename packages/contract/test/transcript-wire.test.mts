import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  UplinkWireError,
  parseConnectorFrame,
  parseSidecarFrame,
  serializeFrame,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
  type TranscriptClip,
  type TranscriptItem,
} from "../src/fleet.ts";

const requestBase = {
  type: "connector.action.request",
  requestId: "transcript-1",
  nodeId: "node-a",
  budgetMs: 5_000,
  fence: 3,
  daemonGeneration: 2,
} as const;

const items: readonly TranscriptItem[] = [
  {
    itemId: "u-1",
    kind: "you",
    revision: 0,
    recordedAt: "2026-09-29T19:52:28.032Z",
    text: "print 1 to 1000",
    clip: { clipped: false },
    abandoned: false,
  },
  {
    itemId: "t-1",
    kind: "tool",
    revision: 2,
    recordedAt: "2026-09-29T19:52:30.000Z",
    toolName: "Bash",
    inputSummary: "seq 1 1000",
    text: "1\n2\n3\n",
    clip: { clipped: true, shownBytes: 6, totalBytes: 3_893 },
    abandoned: false,
    failed: true,
  },
  {
    itemId: "t-2",
    kind: "tool",
    revision: 0,
    recordedAt: null,
    toolName: "Read",
    inputSummary: "",
    text: null,
    clip: { clipped: false },
    abandoned: true,
  },
  { itemId: "d-1", kind: "divider", revision: 0, recordedAt: null, reason: "compaction" },
  { itemId: "d-2", kind: "divider", revision: 1, recordedAt: "2026-09-29T20:00:00Z", reason: "rewind" },
  {
    itemId: "a-1",
    kind: "agent",
    revision: 5,
    recordedAt: "2026-09-29T19:52:31.000Z",
    text: "Done.",
    clip: { clipped: false },
    abandoned: false,
  },
];

const readReply: ConnectorActionReplyFrame = {
  type: "connector.action.reply",
  requestId: "transcript-1",
  action: "transcript.read",
  outcome: "ok",
  result: { items, cursor: "c:114", reachedEnd: false },
};

const chunkReply: ConnectorActionReplyFrame = {
  type: "connector.action.reply",
  requestId: "transcript-1",
  action: "transcript.item.read",
  outcome: "ok",
  result: { text: "4\n5\n", nextOffset: 32_772, totalBytes: 32_772, last: true },
};

function requestText(payload: Record<string, unknown>, action = "transcript.read"): string {
  return JSON.stringify({ ...requestBase, action, payload });
}

function replyText(result: unknown, action = "transcript.read"): string {
  return JSON.stringify({ type: "connector.action.reply", requestId: "r", action, outcome: "ok", result });
}

function withoutField(record: Readonly<Record<string, unknown>>, field: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== field));
}

/** The refusal message, asserted to name the field and never the untrusted value. */
function refusalMessage(parse: () => unknown): string {
  let message: string | undefined;
  assert.throws(parse, (error: unknown) => {
    assert.ok(error instanceof UplinkWireError);
    message = error.message;
    return true;
  });
  return message ?? "";
}

void test("a request missing sessionId, vendor, direction or limit is refused naming only the field", () => {
  const payload = { sessionId: "secret-session-value", vendor: "claude", direction: "after", limit: 20 };
  for (const field of ["sessionId", "vendor", "direction", "limit"] as const) {
    const message = refusalMessage(() => parseSidecarFrame(requestText(withoutField(payload, field))));
    assert.match(message, new RegExp(`field ${field} `, "u"), field);
    for (const other of ["sessionId", "vendor", "direction", "limit"].filter((name) => name !== field)) {
      assert.doesNotMatch(message, new RegExp(`field ${other} `, "u"), `${field} names ${other}`);
    }
    assert.doesNotMatch(message, /secret-session-value/u);
  }
  for (const [field, value] of [["limit", 0], ["limit", 201], ["limit", 1.5], ["direction", "sideways"], ["cursor", ""]] as const) {
    assert.throws(() => parseSidecarFrame(requestText({ ...payload, [field]: value })), UplinkWireError, `${field} ${String(value)}`);
  }
});

void test("a malformed item or chunk is refused rather than read as a default", () => {
  const tool = items[1] as Record<string, unknown>;
  // The control: the well-formed item and chunk parse, so each refusal below is caused by its defect.
  assert.deepEqual(
    parseConnectorFrame(replyText({ items: [tool], cursor: "c", reachedEnd: false })),
    { type: "connector.action.reply", requestId: "r", action: "transcript.read", outcome: "ok", result: { items: [tool], cursor: "c", reachedEnd: false } },
  );
  const chunk = { text: "x", nextOffset: 4, totalBytes: 4, last: true };
  assert.deepEqual(
    parseConnectorFrame(replyText(chunk, "transcript.item.read")),
    { type: "connector.action.reply", requestId: "r", action: "transcript.item.read", outcome: "ok", result: chunk },
  );
  const illegalItems: readonly unknown[] = [
    { ...tool, kind: "system" },
    { ...tool, itemId: "" },
    { ...tool, recordedAt: "yesterday" },
    { ...tool, recordedAt: undefined },
    { ...tool, abandoned: "no" },
    { ...tool, toolName: "" },
    { ...tool, clip: { clipped: true, shownBytes: 10, totalBytes: 10 } },
    { ...tool, clip: { clipped: true, shownBytes: 1 } },
    { ...tool, clip: undefined },
    { ...tool, text: null, clip: { clipped: true, shownBytes: 1, totalBytes: 2 } },
    { itemId: "d", kind: "divider", revision: 0, recordedAt: null, reason: "session-change" },
  ];
  for (const illegal of illegalItems) {
    assert.throws(
      () => parseConnectorFrame(replyText({ items: [illegal], cursor: "c", reachedEnd: false })),
      UplinkWireError,
      JSON.stringify(illegal),
    );
  }
  for (const result of [
    { items: [], cursor: "", reachedEnd: true },
    { items: [], cursor: "c" },
    { items: Array.from({ length: 201 }, () => items[3]), cursor: "c", reachedEnd: false },
  ]) {
    assert.throws(() => parseConnectorFrame(replyText(result)), UplinkWireError);
  }
  for (const result of [
    { text: "x", nextOffset: 5, totalBytes: 4, last: false },
    { text: "x", nextOffset: 4, totalBytes: 4, last: false },
    { text: "x", nextOffset: 3, totalBytes: 4, last: true },
  ]) {
    assert.throws(() => parseConnectorFrame(replyText(result, "transcript.item.read")), UplinkWireError);
  }
});

void test("a canceled prompt stays canceled across the uplink, and only a prompt can be one", () => {
  const sent = [{ ...items[0], canceled: true }, { ...items[5], canceled: true }];
  const frame = parseConnectorFrame(replyText({ items: sent, cursor: "c", reachedEnd: false }));
  assert.deepEqual(frame.type === "connector.action.reply" && frame.action === "transcript.read" && frame.outcome === "ok" ? frame.result.items : undefined,
    [sent[0], items[5]]);
  assert.throws(() => parseConnectorFrame(replyText({ items: [{ ...items[0], canceled: "yes" }], cursor: "c", reachedEnd: false })), UplinkWireError);
});

void test("a prompt's sent IDs cross the uplink up to their limit, and a malformed list is refused", () => {
  const parse = (item: unknown) => parseConnectorFrame(replyText({ items: [item], cursor: "c", reachedEnd: false }));
  const sentIds = Array.from({ length: 64 }, (_, offset) => ({ id: "0123456789abcdef", offset }));
  const itemsOf = (frame: ReturnType<typeof parse>) =>
    frame.type === "connector.action.reply" && frame.action === "transcript.read" && frame.outcome === "ok" ? frame.result.items : undefined;
  assert.deepEqual(itemsOf(parse({ ...items[0], sentIds })), [{ ...items[0], sentIds }]);
  assert.deepEqual(itemsOf(parse({ ...items[5], sentIds })), [items[5]], "only a prompt carries them");
  for (const wrong of [[...sentIds, sentIds[0]], "0123456789abcdef", [{ id: "xyz", offset: 0 }], [{ id: "0123456789abcdef", offset: -1 }]]) {
    assert.throws(() => parse({ ...items[0], sentIds: wrong }), UplinkWireError);
  }
});

const textArbitrary = fc.string({ maxLength: 24 });
const idArbitrary = fc.string({ minLength: 1, maxLength: 16 });
const vendorArbitrary = fc.constantFrom("claude" as const, "codex" as const, "gemini" as const);
const recordedAtArbitrary = fc.option(
  fc.date({ min: new Date("2020-01-01T00:00:00Z"), max: new Date("2030-01-01T00:00:00Z"), noInvalidDate: true })
    .map((date) => date.toISOString()),
  { nil: null },
);
const clipArbitrary: fc.Arbitrary<TranscriptClip> = fc.oneof(
  fc.constant({ clipped: false as const }),
  fc.tuple(fc.nat({ max: 65_536 }), fc.integer({ min: 1, max: 1_000_000 })).map(([shown, extra]) => ({
    clipped: true as const,
    shownBytes: shown,
    totalBytes: shown + extra,
  })),
);
const itemBase = { itemId: idArbitrary, revision: fc.nat(), recordedAt: recordedAtArbitrary };
const itemArbitrary: fc.Arbitrary<TranscriptItem> = fc.oneof(
  fc.record({
    ...itemBase,
    kind: fc.constantFrom("you" as const, "agent" as const),
    text: textArbitrary,
    clip: clipArbitrary,
    abandoned: fc.boolean(),
  }),
  fc.record({
    ...itemBase,
    kind: fc.constant("tool" as const),
    toolName: idArbitrary,
    inputSummary: textArbitrary,
    text: textArbitrary,
    clip: clipArbitrary,
    abandoned: fc.boolean(),
  }),
  fc.record({
    ...itemBase,
    kind: fc.constant("tool" as const),
    toolName: idArbitrary,
    inputSummary: textArbitrary,
    text: fc.constant(null),
    clip: fc.constant({ clipped: false as const }),
    abandoned: fc.boolean(),
  }),
  fc.record({ ...itemBase, kind: fc.constant("divider" as const), reason: fc.constantFrom("compaction" as const, "rewind" as const) }),
);

const generatedRequestArbitrary: fc.Arbitrary<ConnectorActionRequestFrame> = fc.oneof(
  fc.record({
    sessionId: idArbitrary,
    vendor: vendorArbitrary,
    cursor: idArbitrary,
    direction: fc.constantFrom("before" as const, "after" as const),
    limit: fc.integer({ min: 1, max: 200 }),
    requireExisting: fc.boolean(),
    recordedAtOrBefore: fc.constant("2026-06-01T12:00:00.000Z"),
  }, { requiredKeys: ["sessionId", "vendor", "direction", "limit"] })
    .map((payload) => ({ ...requestBase, action: "transcript.read" as const, payload })),
  fc.record({ sessionId: idArbitrary, vendor: vendorArbitrary, itemId: idArbitrary, offset: fc.nat() })
    .map((payload) => ({ ...requestBase, action: "transcript.item.read" as const, payload })),
);

const generatedReplyArbitrary: fc.Arbitrary<ConnectorActionReplyFrame> = fc.oneof(
  fc.record({ items: fc.array(itemArbitrary, { maxLength: 8 }), cursor: idArbitrary, reachedEnd: fc.boolean() })
    .map((result) => ({ ...readReply, result })),
  fc.tuple(textArbitrary, fc.nat({ max: 1_000 }), fc.nat({ max: 1_000 })).map(([text, nextOffset, remaining]) => ({
    ...chunkReply,
    result: { text, nextOffset, totalBytes: nextOffset + remaining, last: remaining === 0 },
  })),
);

void test("generated transcript requests and replies survive parse(serialize(frame)) unchanged", () => {
  fc.assert(
    fc.property(generatedRequestArbitrary, generatedReplyArbitrary, (request, reply) => {
      // Generated records have no prototype, so compare against plain JSON objects.
      assert.deepEqual(parseSidecarFrame(serializeFrame(request)), JSON.parse(serializeFrame(request)) as unknown);
      assert.deepEqual(parseConnectorFrame(serializeFrame(reply)), JSON.parse(serializeFrame(reply)) as unknown);
    }),
    { numRuns: 300 },
  );
});

void test("Cancel's request, outcome and waiting sends cross the uplink, and an unknown outcome is refused", () => {
  const keys = { paneId: "pane-a", keys: ["up"], expectedTerminalId: "term-a", cancelWaiting: { sessionId: "session-a", sendIds: ["send-a"] } };
  const request = parseSidecarFrame(JSON.stringify({ ...requestBase, action: "pane.keys", payload: keys }));
  assert.deepEqual(request.type === "connector.action.request" ? request.payload : undefined, keys);
  const page = parseConnectorFrame(replyText({ items: [], cursor: "c", reachedEnd: false, waiting: ["send-a"] }));
  assert.deepEqual(page.type === "connector.action.reply" && page.outcome === "ok" && page.action === "transcript.read" ? page.result.waiting : undefined, ["send-a"]);
  const answer = (cancel: string, line: object = { inputLine: { rows: [] } }) => parseConnectorFrame(JSON.stringify({ type: "connector.action.reply", requestId: "cancel",
    action: "pane.keys", outcome: "ok", result: { accepted: true, cancel, ...line }, executionDurationMs: 1 }));
  assert.equal(JSON.stringify(answer("partly")).includes('"cancel":"partly"'), true);
  assert.throws(() => answer("done"), UplinkWireError);
  assert.throws(() => answer("partly", {}), UplinkWireError);
});
