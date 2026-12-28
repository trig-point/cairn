import assert from "node:assert/strict";
import test from "node:test";
import type { ServerMessage } from "@cairn/contract";
import {
  NODE_ID,
  paneSizeWorld,
  type Geometry,
  type PaneSizeWorld,
  type SentResize,
} from "./pane-size-harness.mts";

const OCCURRENCE = "occ-1";
const SESSION = { sessionId: "session-1" } as const;
const WIDE: Geometry = { width: 160, height: 48 };
const NARROW: Geometry = { width: 100, height: 30 };

const KEPT: Geometry = { width: 120, height: 40 };

function readyWorld(rows = 24, columns?: number, kept?: Geometry): PaneSizeWorld {
  const world = paneSizeWorld({ kept });
  world.ready();
  world.addAgent(OCCURRENCE, { rows, ...(columns === undefined ? {} : { columns }) });
  return world;
}

function onlyUnsettled(world: PaneSizeWorld): SentResize {
  const unsettled = world.unsettled();
  assert.equal(unsettled.length, 1, "exactly one resize is in flight");
  return unsettled[0]!;
}

function geometryOf(attempt: SentResize): Geometry {
  return { width: attempt.payload.columns, height: attempt.payload.rows };
}

/** The connector applied it: the daemon now reports its rows and the width record holds its columns. */
async function applyAndList(world: PaneSizeWorld, attempt: SentResize): Promise<void> {
  await world.settle(attempt, { kind: "applied" });
  world.observe(OCCURRENCE, attempt.payload.rows, attempt.payload.columns);
}

/** Applies every attempt as it is sent until nothing is in flight. */
async function runToIdle(world: PaneSizeWorld): Promise<void> {
  for (let round = 0; round < 10 && world.unsettled().length > 0; round += 1) {
    await applyAndList(world, onlyUnsettled(world));
  }
  assert.equal(world.unsettled().length, 0, "the pane reaches idle");
}

function resized(replies: readonly ServerMessage[]): ServerMessage[] {
  return replies.filter((reply) => reply.type === "pane.resized");
}

function errorCodes(replies: readonly ServerMessage[]): string[] {
  return replies.flatMap((reply) => reply.type === "error" ? [reply.code] : []);
}

void test("with no holder, the viewing page's size is applied", async () => {
  for (const [kept, sent] of [[undefined, WIDE], [KEPT, KEPT]] as const) {
    const world = readyWorld(24, undefined, kept);
    const viewer = world.page("viewer-a");
    assert.equal(viewer.resize(WIDE), undefined, "an admitted resize gets no message at ingress");
    assert.deepEqual(geometryOf(onlyUnsettled(world)), sent);
    await runToIdle(world);
    world.republish(OCCURRENCE);
    assert.deepEqual(world.observed(OCCURRENCE), sent);
    assert.deepEqual(resized(viewer.replies).map((reply) => reply.type === "pane.resized" && reply.geometry), [sent], "acknowledged once");
  }
});

void test("with a holder, a second page's resize is refused as not the holder, and the holder's size holds", async () => {
  const world = readyWorld();
  const holder = world.page("holder");
  const other = world.page("other");
  const epoch = world.claim("holder", SESSION);
  world.acknowledge();
  holder.resize(WIDE, SESSION, { epoch });
  await runToIdle(world);
  const response = other.resize(NARROW);
  assert.equal(response?.type, "error");
  assert.deepEqual(errorCodes(other.replies), ["no-lease"]);
  assert.equal(world.unsettled().length, 0, "the refused page reaches nothing");
  assert.deepEqual(world.observed(OCCURRENCE), WIDE);
  assert.equal(world.sent.length, 1);
});

void test("reverted replies with both sizes and stops that desired size, while the feed keeps changing", async () => {
  for (const [kept, sent] of [[undefined, WIDE], [KEPT, KEPT]] as const) {
    const world = readyWorld(24, undefined, kept);
    const viewer = world.page("viewer");
    viewer.resize(WIDE);
    await world.settle(onlyUnsettled(world), { kind: "reverted", rows: 24 });
    world.observe(OCCURRENCE, 24, undefined);
    world.observe(OCCURRENCE, 26, undefined);
    world.claim("elsewhere", { sessionId: "session-other" });
    world.acknowledge();
    // A lease change forgets the attempt, so only the revert still holds the size back.
    world.reconciler.leaseChanged(world.leaseKey(SESSION));
    world.observe(OCCURRENCE, 28, undefined);
    assert.equal(world.sent.length, 1, "a revert stops the value it answered");
    assert.deepEqual(resized(viewer.replies), [{
      type: "pane.resized",
      requestId: "viewer-resize-1",
      nodeId: NODE_ID,
      paneId: "w1:p1",
      geometry: { width: sent.width, height: 24 },
      outcome: "reverted",
      requested: { width: sent.width, height: sent.height },
      confirmed: "rows",
    }]);
  }
});

void test("each send names the agent it was sized for, so a queued size cannot land on a replacement", async () => {
  const world = readyWorld();
  const viewer = world.page("viewer");
  viewer.resize(WIDE, SESSION);
  const attempt = onlyUnsettled(world);
  world.depart(OCCURRENCE);
  world.addAgent("occ-2", { sessionId: "session-2", rows: 24 });
  viewer.resize(NARROW, { occurrenceId: "occ-2" });
  await world.settle(attempt, { kind: "unknown" });
  const occupants = world.sent.map((sent) => (sent.payload as Readonly<{ occupant?: unknown }>).occupant);
  assert.deepEqual(occupants, [
    { terminalId: `terminal-${OCCURRENCE}`, sessionId: "session-1" },
    { terminalId: "terminal-occ-2", sessionId: "session-2" },
  ]);
});

void test("a node whose leg does not offer pane.resize is refused not-implemented at once", () => {
  const world = paneSizeWorld();
  world.ready(["pane.read"]);
  world.addAgent(OCCURRENCE, { rows: 24 });
  const viewer = world.page("viewer");
  viewer.resize(WIDE);
  assert.deepEqual(errorCodes(viewer.replies), ["not-implemented"]);
  assert.equal(world.sent.length, 0);
});
