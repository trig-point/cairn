import assert from "node:assert/strict";
import test from "node:test";
import { parseClientMessage, type TransportDropMessage } from "@cairn/contract";
import type { SidecarHealthStatus } from "../src/features/transport/hello.ts";
import { createTransportReporter } from "../src/features/transport/transport-outages.ts";

function setup(status: SidecarHealthStatus | (() => SidecarHealthStatus | Promise<SidecarHealthStatus>) = 200) {
  let now = 0;
  let nextTimer = 0;
  const timers = new Map<number, { due: number; callback: () => void }>();
  const reports: TransportDropMessage[] = [];
  const probes: AbortSignal[] = [];
  const warnings: string[] = [];
  const reporter = createTransportReporter({
    now: () => now,
    wallNow: () => 1_000_000 + now,
    offline: () => false,
    setTimeout(callback, delay) {
      timers.set(++nextTimer, { due: now + delay, callback });
      return nextTimer;
    },
    clearTimeout: (timer) => { timers.delete(timer); },
    async probe(_endpoint, _access, signal) {
      probes.push(signal);
      return typeof status === "function" ? status() : status;
    },
    warn: () => warnings.push("dropped"),
  });
  const publish = (payload: string): void => {
    const message = parseClientMessage(JSON.parse(payload));
    assert.equal(message.type, "transport.drop");
    reports.push(message);
  };
  const endpoint = "ws://localhost/ws";
  const fleet = reporter.socket(endpoint, "fleet");
  const terminal = reporter.socket(endpoint, "terminal");
  const step = async (ms: number): Promise<void> => {
    const target = now + ms;
    for (;;) {
      const next = [...timers].sort((left, right) => left[1].due - right[1].due)[0];
      if (next === undefined || next[1].due > target) break;
      now = Math.max(now, next[1].due);
      timers.delete(next[0]);
      next[1].callback();
    }
    now = target;
    await new Promise((settle) => setImmediate(settle));
  };
  const ack = (index: number): void => {
    reporter.receive({ type: "transport.drop.ack", requestId: reports[index]!.requestId });
  };
  const subscribe = (capable = true): void => fleet.subscribed(capable, publish);
  const recoverTerminal = async (): Promise<void> => {
    terminal.authenticated();
    await step(2_000);
  };
  subscribe();
  terminal.authenticated();
  return { reporter, fleet, terminal, endpoint, subscribe, step, reports, probes, warnings, ack, recoverTerminal, delayTimers: (ms: number) => { now += ms; } };
}

void test("together losses share one report with fleet source and the first recovery time", async () => {
  const run = setup();
  run.terminal.lost({ code: 1006, reason: "arbitrary close reason" });
  run.fleet.lost();
  await run.step(1_000);
  run.subscribe();
  run.terminal.authenticated();
  await run.step(1_999);
  assert.equal(run.reports.length, 0);
  await run.step(1);
  assert.equal(run.probes.length, 1);
  assert.equal(run.reports.length, 1);
  assert.partialDeepStrictEqual(run.reports[0], {
    source: "fleet", startedAtMs: 1_000_000, durationMs: 1_000, closeCode: 1006, closeReason: "redacted",
  });
});

void test("a sibling cannot join after recovery even when the timer is delayed", async () => {
  const run = setup();
  run.terminal.lost();
  run.terminal.authenticated();
  run.delayTimers(2_000);
  run.fleet.lost();
  run.subscribe();
  await run.step(2_000);
  run.ack(0);
  assert.deepEqual(run.reports.map(({ source }) => source), ["terminal", "fleet"]);
  assert.notEqual(run.reports[0]?.requestId, run.reports[1]?.requestId);
});

void test("a sibling lost ten seconds later needs endpoint evidence to join", async () => {
  for (const [status, expected] of [[200, 2], [502, 1], ["no-answer", 1]] as const) {
    const run = setup(status);
    run.terminal.lost();
    await run.step(10_000);
    run.fleet.lost();
    run.subscribe();
    await run.recoverTerminal();
    run.ack(0);
    assert.equal(run.reports.length, expected, String(status));
    if (status === 502) assert.partialDeepStrictEqual(run.reports[0], {
      httpStatus: 502, hop: "origin-to-sidecar", cause: "sidecar-unreachable",
    });
  }
});

void test("a sibling that answered after the outage began starts a new outage at three seconds", async () => {
  const run = setup(530);
  run.terminal.lost();
  await run.step(1_000);
  run.fleet.answered();
  await run.step(2_000);
  run.fleet.lost();
  run.subscribe();
  await run.recoverTerminal();
  run.ack(0);
  assert.equal(run.reports.length, 2);
  assert.notEqual(run.reports[0]?.requestId, run.reports[1]?.requestId);
  assert.partialDeepStrictEqual(run.reports[0], { httpStatus: 530, hop: "tunnel-to-origin", cause: "cloudflare-tunnel" });
});

void test("a drain cycle and a hello that drops inside the hold produce one report", async () => {
  const run = setup();
  const restart = { code: 1012, reason: "service-restart" };
  run.fleet.lost(restart);
  await run.step(1_000);
  run.subscribe();
  await run.step(1_999);
  run.fleet.lost(restart);
  await run.step(2_001);
  assert.equal(run.reports.length, 0);
  run.subscribe();
  await run.step(2_000);
  assert.equal(run.reports.length, 1);
  assert.partialDeepStrictEqual(run.reports[0], { durationMs: 5_000, closeCode: 1012, closeReason: "service-restart" });
});

void test("each completed outage has its own report while another waits for acknowledgement", async () => {
  const run = setup();
  run.terminal.lost();
  await run.recoverTerminal();
  run.terminal.lost();
  await run.recoverTerminal();
  assert.equal(run.reports.length, 1);
  run.ack(0);
  assert.equal(run.reports.length, 2);
  assert.notEqual(run.reports[0]?.requestId, run.reports[1]?.requestId);
});

void test("three acknowledgement waits release once and let the next report through", async () => {
  const run = setup();
  run.terminal.lost({ code: 4999, reason: "" });
  await run.recoverTerminal();
  assert.equal(run.reports[0]?.closeCode, undefined);
  const requestId = run.reports[0]!.requestId;
  run.reporter.receive({ type: "error", requestId, code: "operation-capacity-exhausted", message: "busy" });
  for (const expected of [2, 3]) {
    await run.step(34_999);
    assert.equal(run.reports.length, expected - 1);
    await run.step(1);
    assert.equal(run.reports.length, expected);
    assert.deepEqual(run.reports.at(-1), run.reports[0]);
  }
  run.terminal.lost();
  await run.recoverTerminal();
  await run.step(33_000);
  assert.deepEqual(run.warnings, ["dropped"]);
  assert.equal(run.reports.length, 4);
  run.ack(0);
  run.ack(3);
  await run.step(35_000);
  assert.deepEqual(run.warnings, ["dropped"]);
});

void test("a disabled pane leaves a shared outage and cannot finish it", async () => {
  const run = setup();
  run.terminal.lost();
  run.fleet.lost();
  run.terminal.authenticated();
  run.terminal.discard();
  await run.step(2_000);
  assert.equal(run.reports.length, 0);
  run.subscribe();
  await run.step(2_000);
  assert.equal(run.reports.length, 1);
  assert.equal(run.reports[0]?.durationMs, 2_000);
  run.ack(0);
  const pane = run.reporter.socket(run.endpoint, "terminal");
  pane.authenticated();
  pane.lost();
  run.fleet.lost();
  pane.discard();
  run.subscribe();
  await run.step(2_000);
  assert.equal(run.reports.length, 2);
  assert.equal(run.reports[1]?.source, "fleet");
});

void test("no negotiated capability means no probe, report or warning", async () => {
  const run = setup();
  run.subscribe(false);
  run.terminal.lost();
  await run.recoverTerminal();
  await run.step(150_000);
  assert.deepEqual(run.probes, []);
  assert.equal(run.reports.length, 0);
  assert.deepEqual(run.warnings, []);
  run.subscribe();
  run.terminal.lost();
  await run.recoverTerminal();
  assert.equal(run.reports.length, 1);
  run.fleet.lost();
  run.subscribe(false);
  await run.step(150_000);
  assert.equal(run.reports.length, 1);
  assert.deepEqual(run.warnings, []);
});

void test("the carrier wakes queued reports and overflow drops only the incoming report", async () => {
  const run = setup();
  run.fleet.lost();
  for (let count = 0; count < 17; count += 1) {
    const pane = run.reporter.socket(run.endpoint, "terminal");
    pane.authenticated();
    pane.lost();
    pane.authenticated();
    await run.step(2_000);
    pane.discard();
  }
  assert.equal(run.reports.length, 0);
  assert.deepEqual(run.warnings, ["dropped"]);
  run.subscribe();
  for (let index = 0; index < 16; index += 1) run.ack(index);
  assert.equal(run.reports.length, 16);
  assert.equal(run.reports[0]?.startedAtMs, 1_000_000);
  assert.equal(run.reports[15]?.startedAtMs, 1_030_000);
});

void test("sign-out invalidates both a pending probe and an acknowledgement", async () => {
  const pending = Promise.withResolvers<SidecarHealthStatus>();
  let probeCount = 0;
  const run = setup(() => ++probeCount === 1 ? 503 : pending.promise);
  run.terminal.lost();
  await run.recoverTerminal();
  assert.partialDeepStrictEqual(run.reports[0], { httpStatus: 503, hop: "unknown hop", cause: "http-failure" });
  run.terminal.lost();
  const oldPane = run.reporter.socket(run.endpoint, "terminal");
  oldPane.authenticated();
  await run.recoverTerminal();
  run.reporter.signOut();
  pending.resolve(530);
  assert.equal(run.probes.length, 2);
  assert.ok(run.probes.every((signal) => signal.aborted));
  run.terminal.authenticated();
  oldPane.lost();
  run.subscribe();
  await run.step(150_000);
  assert.equal(run.reports.length, 1);
  assert.deepEqual(run.warnings, []);
});
