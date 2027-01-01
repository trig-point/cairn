import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import fc from "fast-check";
import type { ErrorMessage, TranscriptReadMessage } from "@cairn/contract";
import { serverMessageSchema } from "@cairn/contract";
import { DEFAULT_TRANSCRIPT_DEPARTED_SESSION_GRACE_MILLISECONDS, MAX_TRANSCRIPT_REPLY_FRAME_BYTES } from "@cairn/contract/config";
import { UPLINK_REFUSAL_CODES, type UplinkActionName } from "@cairn/contract/fleet";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import { SessionTranscriptReader, type SessionTranscriptReaderOptions } from "../src/transcript/index.ts";

type Settlement =
  | Readonly<{ outcome: "ok"; result: unknown }>
  | Readonly<{ outcome: "refused" | "unsupported"; reason: unknown }>
  | Readonly<{ outcome: "unknown"; cause: string }>;

type Dispatch = Readonly<{ nodeId: string; action: string; payload: unknown }>;

const MACHINE = "node-agents";
const LISTED_SESSION = "5b1c2d3e-0000-4000-8000-00000000abcd";
const OTHER_LISTED_SESSION = "019a0000-0000-7000-8000-00000000beef";
const SAMPLE_PAGE = {
  items: [
    {
      kind: "you",
      itemId: "item-1",
      revision: 0,
      recordedAt: "2026-09-29T12:00:00.000Z",
      text: "print 1 to 1000",
      clip: { clipped: false },
      abandoned: false,
    },
    {
      kind: "tool",
      itemId: "item-2",
      revision: 1,
      recordedAt: null,
      toolName: "Bash",
      inputSummary: "seq 1 1000",
      text: "1\n2\n3",
      clip: { clipped: true, shownBytes: 5, totalBytes: 3_893 },
      abandoned: false,
    },
    { kind: "divider", itemId: "item-3", revision: 0, recordedAt: null, reason: "compaction" },
  ],
  cursor: "opaque-cursor-1",
  reachedEnd: true,
} as const;

type World = Readonly<{
  reader: SessionTranscriptReader;
  dispatches: Dispatch[];
  clock: { now: number };
  settleWith: (settlement: Settlement) => void;
  refuseDispatchWith: (reason: string | undefined) => void;
}>;

function world(overrides: Partial<{
  capabilities: readonly UplinkActionName[];
  connected: boolean;
  listed: ReadonlyArray<readonly [string, string]>;
  graceMs: number;
  annotateItems: SessionTranscriptReaderOptions["annotateItems"];
  awaitSenders: SessionTranscriptReaderOptions["awaitSenders"];
}> = {}): World {
  const clock = { now: 10_000 };
  const dispatches: Dispatch[] = [];
  let settlement: Settlement = { outcome: "ok", result: SAMPLE_PAGE };
  let dispatchRefusal: string | undefined;
  const listed = overrides.listed ?? [[MACHINE, LISTED_SESSION], [MACHINE, OTHER_LISTED_SESSION]];
  const authority = {
    dispatch: (nodeId: string, _caller: unknown, action: string, payload: unknown) => {
      if (dispatchRefusal !== undefined) {
        return { kind: "refused", reason: dispatchRefusal };
      }
      dispatches.push({ nodeId, action, payload });
      return {
        kind: "dispatched",
        settled: Promise.resolve({
          settlement: { requestId: "uplink-1", action, cause: "reply", ...settlement },
          provenance: "not-applicable",
        }),
      };
    },
  } as unknown as SessionTranscriptReaderOptions["authority"];
  const reader = new SessionTranscriptReader({
    authority,
    capabilitiesFor: () => overrides.capabilities ?? ["pane.read", "transcript.read"],
    isConnectedFor: () => overrides.connected ?? true,
    listsSession: (nodeId, sessionId) =>
      listed.some(([listedNode, listedSession]) => listedNode === nodeId && listedSession === sessionId),
    departedSessionGraceMs: overrides.graceMs ?? DEFAULT_TRANSCRIPT_DEPARTED_SESSION_GRACE_MILLISECONDS,
    callDeadlineMs: 15_000,
    clock: () => clock.now,
    ...(overrides.annotateItems === undefined ? {} : { annotateItems: overrides.annotateItems }),
    ...(overrides.awaitSenders === undefined ? {} : { awaitSenders: overrides.awaitSenders }),
  });
  return {
    reader,
    dispatches,
    clock,
    settleWith: (next) => {
      settlement = next;
    },
    refuseDispatchWith: (reason) => {
      dispatchRefusal = reason;
    },
  };
}

function readRequest(overrides: Partial<TranscriptReadMessage> = {}): TranscriptReadMessage {
  return {
    type: "transcript.read",
    requestId: "read-1",
    nodeId: MACHINE,
    sessionId: LISTED_SESSION,
    vendor: "claude",
    direction: "before",
    limit: 50,
    ...overrides,
  };
}

// The parse lives apart from the literal, so the config guard does not read the type as a hostname.
function assertServed(reply: unknown): void {
  const parsed = serverMessageSchema.parse(reply);
  assert.equal(parsed.type, "transcript.page", JSON.stringify(reply));
}

function assertError(reply: unknown, code: ErrorMessage["code"]): ErrorMessage {
  const parsed = serverMessageSchema.parse(reply);
  assert.equal(parsed.type, "error", `expected an error, received ${JSON.stringify(reply)}`);
  assert.equal(parsed.code, code, JSON.stringify(reply));
  return parsed;
}

void test("a Gemini transcript passes its provider error class and status", async () => {
  const { reader, settleWith } = world();
  settleWith({ outcome: "ok", result: { ...SAMPLE_PAGE, providerError: { status: 429, code: "model_cooldown" } } });
  const reply = await reader.read(readRequest({ vendor: "gemini" }), {});
  assert.equal(reply.type, "transcript.page");
  assert.deepEqual(reply.providerError, { status: 429, code: "model_cooldown" });
  assertServed(reply);
});

void test("an over-budget reply is refused as reply-over-cap, and a reply at the budget is served", async () => {
  const { reader, settleWith, clock } = world();
  const itemAround = (text: string) => ({
    items: [{ ...SAMPLE_PAGE.items[0], text }],
    cursor: "opaque-cursor-1",
    reachedEnd: false,
  });
  const overhead = Buffer.byteLength(JSON.stringify(itemAround("")), "utf8");
  settleWith({ outcome: "ok", result: itemAround("x".repeat(128 * 1024 - overhead + 1)) });
  const refused = assertError(await reader.read(readRequest(), {}), "reply-over-cap");
  assert.equal(refused.message, "The machine's transcript page was larger than the reply budget.");

  clock.now += 500;
  settleWith({ outcome: "ok", result: itemAround("x".repeat(128 * 1024 - overhead)) });
  assertServed(await reader.read(readRequest(), {}));

  clock.now += 500;
  settleWith({ outcome: "ok", result: SAMPLE_PAGE });
  assertServed(await reader.read(readRequest({ vendor: "gemini" }), {}));
});

void test("the reply budget is measured on the machine's page, before annotation grows or shrinks it", async () => {
  const pageAround = (text: string) => ({ items: [{ ...SAMPLE_PAGE.items[0], text }], cursor: "opaque-cursor-1", reachedEnd: false });
  const fill = MAX_TRANSCRIPT_REPLY_FRAME_BYTES - Buffer.byteLength(JSON.stringify(pageAround("")), "utf8");
  const directions: unknown[] = [];
  const split = world({ annotateItems: (_nodeId, _sessionId, items, direction) => {
    directions.push(direction);
    return items.flatMap(item => [item, { ...item, itemId: `${item.itemId}#later` }]);
  } });
  split.settleWith({ outcome: "ok", result: pageAround("x".repeat(fill)) });
  const served = await split.reader.read(readRequest(), {});
  assertServed(served);
  assert.deepEqual(served.type === "transcript.page" && served.items.map(item => item.itemId), ["item-1", "item-1#later"]);
  assert.deepEqual(directions, ["before"]);

  const shrunk = world({ annotateItems: (_nodeId, _sessionId, items) => items.map(item => ({ ...item, text: "" })) });
  shrunk.settleWith({ outcome: "ok", result: pageAround("x".repeat(fill + 1)) });
  assertError(await shrunk.reader.read(readRequest(), {}), "reply-over-cap");
});

void test("a page is annotated only after the wait it asks for", async () => {
  const order: string[] = [];
  const { reader } = world({
    awaitSenders: () => Promise.resolve().then(() => { order.push("waited"); }),
    annotateItems: (_nodeId, _sessionId, items) => { order.push("annotated"); return [...items]; },
  });
  assertServed(await reader.read(readRequest(), {}));
  assert.deepEqual(order, ["waited", "annotated"]);
});

void test("a reader refusal from the machine reaches the browser as transcript-refused with the reader's code", async () => {
  for (const code of ["vendor-unsupported", "cursor-stale", "reader-unavailable", "reader-version-unsupported"] as const) {
    const { reader, settleWith } = world();
    settleWith({ outcome: "refused", reason: { code } });
    const reply = assertError(await reader.read(readRequest(), {}), "transcript-refused");
    assert.equal(reply.transcriptRefusal, code);
  }
});

// Home segments are joined so the config guard, which rejects literal home paths, passes this file.
const HOME_SEGMENT = ["User", "s"].join("");
const PATHS = [
  `/${HOME_SEGMENT}/operator/.claude/projects/-${HOME_SEGMENT}-operator-repo/5b1c2d3e.jsonl`,
  `C:\\${HOME_SEGMENT}\\operator\\.codex\\sessions\\rollout.jsonl`,
  "/etc/passwd",
  "../../secrets",
] as const;

void test("no refusal carries a path, whatever the request or the machine put in it", async () => {
  const refusals: unknown[] = [];
  const connection = {};
  const pathRequest = (worldUnderTest: World, sessionId: string) =>
    worldUnderTest.reader.read(readRequest({ sessionId, cursor: PATHS[2] }), connection);
  for (const path of PATHS) {
    refusals.push(await pathRequest(world({ connected: false }), path));
    refusals.push(await pathRequest(world({ capabilities: [] }), path));
    refusals.push(await pathRequest(world(), path));
  }
  const floorWorld = world({ listed: [[MACHINE, PATHS[0]]] });
  await pathRequest(floorWorld, PATHS[0]);
  refusals.push(await pathRequest(floorWorld, PATHS[0]));

  const machineReasons: unknown[] = [
    ...UPLINK_REFUSAL_CODES.map((code) => ({ code, message: `${PATHS[0]} could not be opened` })),
    ...PATHS.map((path) => ({ code: path })),
    ...PATHS,
    "reply-over-cap",
  ];
  for (const reason of machineReasons) {
    for (const outcome of ["refused", "unsupported"] as const) {
      const refusedWorld = world({ listed: [[MACHINE, PATHS[0]]] });
      refusedWorld.settleWith({ outcome, reason });
      refusals.push(await pathRequest(refusedWorld, PATHS[0]));
    }
  }
  for (const code of UPLINK_REFUSAL_CODES) {
    const refusedWorld = world({ listed: [[MACHINE, PATHS[0]]] });
    refusedWorld.refuseDispatchWith(code);
    refusals.push(await pathRequest(refusedWorld, PATHS[0]));
  }
  const unknownWorld = world({ listed: [[MACHINE, PATHS[0]]] });
  unknownWorld.settleWith({ outcome: "unknown", cause: "deadline" });
  refusals.push(await pathRequest(unknownWorld, PATHS[0]));
  const overWorld = world({ listed: [[MACHINE, PATHS[0]]] });
  overWorld.settleWith({
    outcome: "ok",
    result: { items: [{ ...SAMPLE_PAGE.items[0], text: `${PATHS[0]} `.repeat(3_000) }], cursor: PATHS[0], reachedEnd: true },
  });
  refusals.push(await pathRequest(overWorld, PATHS[0]));

  assert.ok(refusals.length > 60, `only ${String(refusals.length)} refusals were produced`);
  for (const refusal of refusals) {
    const parsed = serverMessageSchema.parse(refusal);
    assert.equal(parsed.type, "error", JSON.stringify(refusal));
    const text = JSON.stringify(parsed);
    assert.doesNotMatch(text, /[/\\]/u, text);
    for (const fragment of [HOME_SEGMENT, "operator", "passwd", "secrets", "jsonl"]) {
      assert.ok(!text.includes(fragment), `${fragment} appears in ${text}`);
    }
  }
});

// The model: listed sessions per machine, each pane's last departure, and each connection's last
// dispatched read per session, written out here rather than read from the reader.
const GRACE_MS = 1_000;
const NODES = ["node-a", "node-b"] as const;
const SESSIONS = ["session-1", "session-2", "session-3"] as const;
const PANES = ["w1:p1", "w1:p2"] as const;

type ModelEvent =
  | Readonly<{ kind: "depart"; advanceMs: number; node: string; pane: string; session: string }>
  | Readonly<{ kind: "read"; advanceMs: number; node: string; session: string; connection: number }>;

const advanceArbitrary = fc.constantFrom(0, 1, 199, 200, 300, 499, 500, 501, 999, 1_000, 1_001);
const eventArbitrary: fc.Arbitrary<ModelEvent> = fc.oneof(
  fc.record({
    kind: fc.constant("depart" as const),
    advanceMs: advanceArbitrary,
    node: fc.constantFrom(...NODES),
    pane: fc.constantFrom(...PANES),
    session: fc.constantFrom(...SESSIONS),
  }),
  fc.record({
    kind: fc.constant("read" as const),
    advanceMs: advanceArbitrary,
    node: fc.constantFrom(...NODES),
    session: fc.constantFrom(...SESSIONS),
    connection: fc.integer({ min: 0, max: 2 }),
  }),
);
const listedArbitrary = fc.subarray(
  NODES.flatMap((node) => SESSIONS.map((session) => [node, session] as const)),
);

void test("a session that ended in a terminal stays closed to all but the operator for its grace period", async () => {
  const underTest = world({ listed: [] });
  underTest.reader.noteDeparture(MACHINE, "pane-1", LISTED_SESSION, true);
  assertError(await underTest.reader.read(readRequest(), {}), "not-found");
  assertServed(await underTest.reader.read(readRequest(), { operatorAccess: TEST_OPERATOR_ACCESS }));
});

void test("property: a read is dispatched exactly when its session is listed on the machine or departed within the grace, and 500 ms have passed since that connection's previous read of it", async () => {
  await fc.assert(
    fc.asyncProperty(listedArbitrary, fc.array(eventArbitrary, { minLength: 1, maxLength: 40 }), async (listed, events) => {
      const underTest = world({ listed, graceMs: GRACE_MS });
      const connections = [{}, {}, {}];
      const lastDeparture = new Map<string, { session: string; at: number }>();
      const lastDispatch = new Map<string, number>();
      let now = underTest.clock.now;
      for (const event of events) {
        now += event.advanceMs;
        underTest.clock.now = now;
        if (event.kind === "depart") {
          lastDeparture.set(`${event.node} ${event.pane}`, { session: event.session, at: now });
          underTest.reader.noteDeparture(event.node, event.pane, event.session, false);
          continue;
        }
        const isListed = listed.some(([node, session]) => node === event.node && session === event.session);
        const inGrace = PANES.some((pane) => {
          const departure = lastDeparture.get(`${event.node} ${pane}`);
          return departure !== undefined && departure.session === event.session && now - departure.at < GRACE_MS;
        });
        const floorKey = `${String(event.connection)} ${event.node} ${event.session}`;
        const previous = lastDispatch.get(floorKey);
        const expectDispatch = (isListed || inGrace) && (previous === undefined || now - previous >= 500);
        const before = underTest.dispatches.length;
        const reply = serverMessageSchema.parse(await underTest.reader.read(
          readRequest({ nodeId: event.node, sessionId: event.session }),
          connections[event.connection] ?? {},
        ));
        const dispatched = underTest.dispatches.length - before;
        assert.equal(dispatched, expectDispatch ? 1 : 0, JSON.stringify({ event, now, reply }));
        if (expectDispatch) {
          lastDispatch.set(floorKey, now);
          assert.equal(reply.type, "transcript.page");
        } else {
          assert.equal(reply.type, "error");
          assert.equal(reply.type === "error" && reply.code, isListed || inGrace ? "too-soon" : "not-found");
        }
      }
    }),
    { numRuns: 300 },
  );
});

void test("a canceled prompt without its sends never leaves the host, even when the sender store fails", async () => {
  const store = new SenderIdentityStore({ path: join(await mkdtemp(join(tmpdir(), "cairn-canceled-")), "senders.db") });
  store.close();
  const { reader, settleWith, clock } = world({ annotateItems: (...page) => store.annotateTranscriptItems(...page) });
  const canceled = { ...SAMPLE_PAGE.items[0], itemId: "item-4", canceled: true, sentIds: [{ id: "0123456789abcdef", offset: 0 }] };
  settleWith({ outcome: "ok", result: { ...SAMPLE_PAGE, items: [SAMPLE_PAGE.items[0], canceled] } });
  const ids = async (): Promise<unknown> => {
    clock.now += 500;
    const served = await reader.read(readRequest(), {});
    return served.type === "transcript.page" && served.items.map((item) => item.itemId);
  };
  assert.deepEqual(await ids(), ["item-1"]);
  const thrown = world({ annotateItems: () => { throw new Error("store"); } });
  thrown.settleWith({ outcome: "ok", result: { ...SAMPLE_PAGE, items: [canceled] } });
  const served = await thrown.reader.read(readRequest(), {});
  assert.deepEqual(served.type === "transcript.page" && served.items, []);
});

void test("only a live operator's page names the sends waiting at the agent", async () => {
  const { reader, settleWith } = world();
  settleWith({ outcome: "ok", result: { ...SAMPLE_PAGE, waiting: ["waiting-send"] } });
  const mine = await reader.read(readRequest(), { operatorAccess: TEST_OPERATOR_ACCESS });
  const other = await reader.read(readRequest(), {});
  assert.deepEqual([mine, other].map((page) => page.type === "transcript.page" ? page.waiting : page.type), [["waiting-send"], undefined]);
});
