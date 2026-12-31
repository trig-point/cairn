import assert from "node:assert/strict";
import { test } from "node:test";
import type { GatewayMoveAgentsResultMessage } from "@cairn/contract";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { fakePlane } from "./fake-lane-plane.mts";
import { readGatewayMoveAgents, readGatewayMoveStoppedAgents, waitForGatewayPause } from "../src/gateway-move-observations.ts";

type Busy = Extract<GatewayMoveAgentsResultMessage["result"], { kind: "busy" }>;
const earlier: Busy = {
  kind: "busy",
  busy: [{ machine: "one", agentId: "agent-one", name: "One", kind: "codex", sessionId: "session-one", state: "working", route: "gateway" }],
  notKnown: [{ machine: "two", agentId: "agent-two", name: "Two", kind: "claude", state: "unknown", route: "not-known" }],
  machines: ["unlisted"],
};
const signal = (): AbortSignal => new AbortController().signal;
const clock: RetryClock = { now: () => 0, wait: () => Promise.resolve() };

void test("waits until the host reports the pause reached", async () => {
  let requests = 0;
  let waits = 0;
  const updates: string[][] = [];
  const fake = fakePlane({}, request => {
    assert.equal(request.type, "gateway.pause.request");
    requests += 1;
    return [{ type: "gateway.pause.result", requestId: request.requestId, state: requests === 1 ? "waiting" : "reached", waitingOn: requests === 1 ? ["write"] : [] }];
  });
  await waitForGatewayPause(fake.plane, signal(), { clock: { ...clock, wait: () => { waits += 1; return Promise.resolve(); } }, onWaiting: waitingOn => updates.push(waitingOn) });
  assert.equal(requests, 2);
  assert.equal(waits, 1);
  assert.deepEqual(updates, [["write"]]);
});

void test("pause failures never report success", async () => {
  for (const { failure, expected } of [
    { failure: "none", expected: /no open gateway move/ },
    { failure: "error", expected: /Host refused the request: validation-failed: refused/ },
    { failure: "wrong", expected: /Unexpected host reply: gateway\.move\.agents\.result/ },
    { failure: "close", expected: /plane connection closed/ },
    { failure: "cancel", expected: /aborted/ },
  ] as const) {
    const controller = new AbortController();
    const fake = fakePlane({}, request => {
      assert.equal(request.type, "gateway.pause.request");
      if (failure === "close") return ["close"];
      if (failure === "cancel") { controller.abort(new Error("cancelled")); return []; }
      if (failure === "error") return [{ type: "error", requestId: request.requestId, code: "validation-failed", message: "refused" }];
      if (failure === "wrong") return [{ type: "gateway.move.agents.result", requestId: request.requestId, result: { kind: "fleet-not-read" } }];
      return [{ type: "gateway.pause.result", requestId: request.requestId, state: "none", waitingOn: [] }];
    });
    await assert.rejects(waitForGatewayPause(fake.plane, controller.signal, { clock }), expected, failure);
  }
});

void test("cancelling during the pause delay stops the next request", async () => {
  const controller = new AbortController();
  const fake = fakePlane({}, request => {
    assert.equal(request.type, "gateway.pause.request");
    return [{ type: "gateway.pause.result", requestId: request.requestId, state: "waiting", waitingOn: [] }];
  });
  await assert.rejects(waitForGatewayPause(fake.plane, controller.signal, {
    clock: { ...clock, wait: () => { controller.abort(new Error("cancelled")); return Promise.resolve(); } },
  }), /cancelled/);
  assert.equal(fake.sent.length, 1);
});

void test("a reached reply fails if cancellation or disconnection has already occurred", async () => {
  for (const condition of ["cancelled", "closed"] as const) {
    const controller = new AbortController();
    const fake = fakePlane({}, request => {
      assert.equal(request.type, "gateway.pause.request");
      return [{ type: "gateway.pause.result", requestId: request.requestId, state: "reached", waitingOn: [] }];
    });
    const closed = new Error("plane connection closed");
    let connectionClosed = false;
    const plane: typeof fake.plane = {
      ...fake.plane,
      closedError: () => connectionClosed ? closed : undefined,
      waitFor: async (match, waitSignal, fromIndex) => {
        const reply = await fake.plane.waitFor(match, waitSignal, fromIndex);
        if (condition === "cancelled") controller.abort(new Error("cancelled"));
        else connectionClosed = true;
        return reply;
      },
    };
    await assert.rejects(waitForGatewayPause(plane, controller.signal, { clock }),
      condition === "cancelled" ? /cancelled/ : /plane connection closed/, condition);
  }
});

void test("preserves both earlier lists and unlisted machines through the move", async () => {
  const stopped: Extract<GatewayMoveAgentsResultMessage["result"], { kind: "stopped" }> = { kind: "stopped", agents: [], machines: ["still-unlisted"] };
  const fake = fakePlane({}, request => {
    assert.equal(request.type, "gateway.move.agents.request");
    if (request.busy === undefined) return [{ type: "gateway.move.agents.result", requestId: request.requestId, result: earlier }];
    assert.deepEqual(request.busy, [...earlier.busy, ...earlier.notKnown]);
    return [{ type: "gateway.move.agents.result", requestId: request.requestId, result: stopped }];
  });
  const before = await readGatewayMoveAgents(fake.plane, signal());
  assert.deepEqual(before, earlier);
  assert.deepEqual(await readGatewayMoveStoppedAgents(fake.plane, before, signal()), stopped);
});

void test("agent reads reject incomplete and wrong replies", async () => {
  for (const before of [true, false]) {
    for (const { failure, expected } of [
      { failure: "fleet-not-read", expected: /fleet-not-read/ },
      { failure: "wrong-kind", expected: before ? /Cannot read busy agents: stopped/ : /Cannot read stopped agents: busy/ },
      { failure: "error", expected: /Host refused the request: validation-failed: refused/ },
      { failure: "wrong-message", expected: /Unexpected host reply: gateway\.pause\.result/ },
      { failure: "close", expected: /plane connection closed/ },
    ] as const) {
      const fake = fakePlane({}, request => {
        assert.equal(request.type, "gateway.move.agents.request");
        if (failure === "close") return ["close"];
        if (failure === "error") return [{ type: "error", requestId: request.requestId, code: "validation-failed", message: "refused" }];
        if (failure === "wrong-message") return [{ type: "gateway.pause.result", requestId: request.requestId, state: "reached", waitingOn: [] }];
        const result: GatewayMoveAgentsResultMessage["result"] = failure === "fleet-not-read" ? { kind: "fleet-not-read" }
          : before ? { kind: "stopped", agents: [], machines: [] } : earlier;
        return [{ type: "gateway.move.agents.result", requestId: request.requestId, result }];
      });
      const read = before ? readGatewayMoveAgents(fake.plane, signal()) : readGatewayMoveStoppedAgents(fake.plane, earlier, signal());
      await assert.rejects(read, expected, `${String(before)} ${failure}`);
    }
  }
});
