import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type WebSocket from "ws";
import { SIDECAR_AUTH_SUBPROTOCOL } from "@cairn/contract";
import { CONNECTOR_PROTOCOL_VERSION, FLEET_REFUSAL_HEADER, FLEET_REFUSAL_DENIED, FLEET_REFUSAL_UNAVAILABLE, FLEET_REFUSAL_REVOKED, machineSubprotocols, parseConnectorFrame } from "@cairn/contract/fleet";
import { checkAdmission, preflightAdmission, probeAdmission, type AdmissionSocketFactory } from "../src/admission-probe.ts";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";

type Outcome = "ack" | "wrong-node" | "wrong-protocol" | "malformed" | "empty" | "denied" | "unavailable" | "revoked" | "bare" | "silent" | "transport" | "construction" | "close";
function sockets(outcomes: readonly Outcome[], clock: SteppedAdmissionClock) {
  const sends: string[] = [];
  const protocols: readonly string[][] = [];
  const captures = protocols as string[][];
  let attempts = 0;
  let terminated = 0;
  const factory: AdmissionSocketFactory = (_url, offered, timeout) => {
    captures.push([...offered]);
    const outcome = outcomes[Math.min(attempts++, outcomes.length - 1)]!;
    if (outcome === "construction") throw new Error("runtime-private-diagnostic");
    const socket = new EventEmitter() as EventEmitter & { send(text: string): void; terminate(): void };
    socket.terminate = () => { terminated += 1; };
    socket.send = (text) => {
      sends.push(text);
      queueMicrotask(() => {
        if (outcome === "malformed") socket.emit("message", Buffer.from("{"));
        else if (outcome === "empty") socket.emit("message", Buffer.from(""));
        else socket.emit("message", Buffer.from(JSON.stringify({ type: "connector.hello.ack", protocolVersion: outcome === "wrong-protocol" ? CONNECTOR_PROTOCOL_VERSION + 1 : CONNECTOR_PROTOCOL_VERSION,
          nodeId: outcome === "wrong-node" ? "other-node" : "member-node", fence: 1, incarnation: "fixture-incarnation" })));
      });
    };
    queueMicrotask(() => {
      if (["denied", "revoked", "unavailable", "bare"].includes(outcome)) {
        const marker = outcome === "denied" ? FLEET_REFUSAL_DENIED : outcome === "revoked" ? FLEET_REFUSAL_REVOKED : outcome === "unavailable" ? FLEET_REFUSAL_UNAVAILABLE : undefined;
        socket.emit("unexpected-response", {}, { statusCode: outcome === "unavailable" ? 503 : 403, headers: { [FLEET_REFUSAL_HEADER]: marker }, resume() {} });
      } else if (outcome === "transport") socket.emit("error", new Error("runtime-private-diagnostic"));
      else if (outcome === "close") socket.emit("close", 1006);
      else if (outcome === "silent") clock.step(timeout);
      else socket.emit("open");
    });
    return socket as unknown as WebSocket;
  };
  return { factory, sends, protocols, attempts: () => attempts, terminated: () => terminated };
}
function input(clock: SteppedAdmissionClock, socket: AdmissionSocketFactory) {
  return { url: "ws://127.0.0.1:8422/connector", nodeId: "member-node", secret: Buffer.from("runtime-member-secret").toString("base64url"), forkCommit: "fixture-fork", daemonProtocolVersion: 22, build: "55c8cd4d", clock, socket };
}

void test("preflight emits the exact secret-free public-auth-only upgrade and accepts only available denied", async () => {
  for (const outcome of ["denied", "revoked", "unavailable", "bare", "transport", "silent", "ack"] as const) {
    const clock = new SteppedAdmissionClock();
    const fixture = sockets([outcome], clock);
    assert.equal(await preflightAdmission({ url: "ws://127.0.0.1:8422/connector", clock, socket: fixture.factory }), outcome === "denied");
    assert.deepEqual(fixture.protocols, [[SIDECAR_AUTH_SUBPROTOCOL]]);
    assert.deepEqual(fixture.sends, []);
    assert.equal(clock.pendingTimers(), 0);
    assert.equal(fixture.terminated(), 1);
  }
});

void test("probe sends only the contract minimal hello with actual daemon and build fields and accepts matching ack", async () => {
  const clock = new SteppedAdmissionClock();
  const fixture = sockets(["ack"], clock);
  const inputs = input(clock, fixture.factory);
  assert.deepEqual(await probeAdmission(inputs), { kind: "admitted", nodeId: "member-node", incarnation: "fixture-incarnation" });
  assert.equal(JSON.stringify(fixture.protocols) === JSON.stringify([[...machineSubprotocols(inputs.secret)]]), true, "machine auth subprotocols differ");
  assert.equal(fixture.sends.length, 1);
  assert.deepEqual(parseConnectorFrame(fixture.sends[0]!), {
    type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "fixture-fork", daemonProtocolVersion: 22, build: "55c8cd4d",
  });
  assert.equal(clock.pendingTimers(), 0);
});

for (const [outcome, reason] of [
  ["construction", "socket-construction"], ["transport", "socket-error"], ["silent", "timeout"],
  ["bare", "unexpected-http-response"], ["close", "connection-closed"],
  ["malformed", "invalid-frame"], ["empty", "invalid-frame"], ["wrong-protocol", "acknowledgment-mismatch"],
  ["wrong-node", "acknowledgment-mismatch"],
] as const) void test(`probe names ${outcome} without disclosing input or promoting control`, async () => {
  const clock = new SteppedAdmissionClock();
  const fixture = sockets([outcome], clock);
  const inputs = input(clock, fixture.factory);
  const result = await probeAdmission(inputs);
  assert.deepEqual(result, { kind: "unconfirmed", reason });
  assert.ok(!JSON.stringify(result).includes(inputs.secret));
  assert.ok(!JSON.stringify(result).includes("runtime-private-diagnostic"));
  assert.equal(fixture.terminated(), outcome === "construction" ? 0 : 1);
  assert.ok(fixture.sends.every((text) => parseConnectorFrame(text).type === "connector.hello"));
  assert.equal(clock.pendingTimers(), 0);
});

void test("one stepped ceiling polls fresh current denial; newer unavailable invalidates older denied", async () => {
  const clock = new SteppedAdmissionClock();
  const fixture = sockets(["denied", "unavailable"], clock);
  const result = await checkAdmission({ ...input(clock, fixture.factory), ceilingMilliseconds: 1_000 });
  assert.deepEqual(result, { kind: "unavailable" });
  assert.equal(clock.now(), 1_000);
  assert.equal(fixture.attempts(), 2);
  assert.equal(clock.pendingTimers(), 0);
});

void test("current denied stays not admitted only through its whole ceiling; revoked stops immediately", async () => {
  for (const outcome of ["denied", "revoked"] as const) {
    const clock = new SteppedAdmissionClock();
    const fixture = sockets([outcome], clock);
    const result = await checkAdmission({ ...input(clock, fixture.factory), ceilingMilliseconds: 1_000 });
    assert.deepEqual(result, { kind: outcome });
    assert.equal(clock.now(), outcome === "revoked" ? 0 : 1_000);
  }
});

void test("late admitted ack ends polling and cancellation cannot become denied", async () => {
  const clock = new SteppedAdmissionClock();
  const fixture = sockets(["denied", "ack"], clock);
  assert.equal((await checkAdmission(input(clock, fixture.factory))).kind, "admitted");
  assert.equal(fixture.attempts(), 2);
  const abort = new AbortController();
  abort.abort();
  assert.deepEqual(await checkAdmission({ ...input(clock, fixture.factory), signal: abort.signal }), { kind: "unconfirmed", reason: "cancelled" });
  assert.equal(fixture.attempts(), 2);
});
