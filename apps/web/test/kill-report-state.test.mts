import assert from "node:assert/strict";
import test from "node:test";

import type { AgentKillReportMessage, ServerMessage } from "@cairn/contract";

import { killReportView } from "../src/features/kill/report.ts";
import { KillStateStore, type KillTarget } from "../src/features/kill/state.ts";

const target: KillTarget = {
  nodeId: "orbit",
  sessionId: "session-invoice-retry",
  agentId: "invoice-retry",
  occurrenceId: "occurrence-7",
  paneId: "pane-invoice-retry",
};
const requestId = "kill-1";
const REPORT_DUE_MS = 13_000;

/** A clock and timer the test moves by hand, so the due time is reached without waiting. */
class StepTimer {
  public nowMs = 1_000;
  private readonly timers = new Set<{ dueMs: number; callback: () => void }>();

  public readonly schedule = (callback: () => void, delayMs: number): (() => void) => {
    const timer = { dueMs: this.nowMs + delayMs, callback };
    this.timers.add(timer);
    return () => {
      this.timers.delete(timer);
    };
  };

  public get armed(): number {
    return this.timers.size;
  }

  /** Moves the clock without firing anything, the way a hidden tab's throttled timer behaves. */
  public skip(milliseconds: number): void {
    this.nowMs += milliseconds;
  }

  public advance(milliseconds: number): void {
    this.nowMs += milliseconds;
    for (const timer of [...this.timers]) {
      if (timer.dueMs <= this.nowMs) {
        this.timers.delete(timer);
        timer.callback();
      }
    }
  }
}

function createStore(timer: StepTimer): KillStateStore {
  return new KillStateStore({
    now: () => "2026-09-27T12:00:00.000Z",
    nowMs: () => timer.nowMs,
    schedule: timer.schedule,
  });
}

function startKill(store: KillStateStore, killRequestId = requestId): void {
  const confirmationId = store.beginConfirm(target);
  assert.ok(confirmationId !== null);
  store.confirm(target.occurrenceId, confirmationId);
  assert.ok(store.beginKill({ ...target, requestId: killRequestId, confirmationId }));
}

function ack(options: Readonly<{ daemonResult?: "accepted" | "unknown"; reportDueMs?: number; forRequestId?: string }> = {}): ServerMessage {
  return {
    type: "agent.kill.ack",
    requestId: options.forRequestId ?? requestId,
    nodeId: target.nodeId,
    agentId: target.agentId,
    occurrenceId: target.occurrenceId,
    sessionId: target.sessionId,
    paneId: target.paneId,
    daemonResult: options.daemonResult ?? "accepted",
    ...(options.reportDueMs === undefined ? {} : { reportDueMs: options.reportDueMs }),
  };
}

function report(overrides: Partial<AgentKillReportMessage> = {}): AgentKillReportMessage {
  return {
    type: "agent.kill.report",
    requestId,
    nodeId: target.nodeId,
    agentId: target.agentId,
    occurrenceId: target.occurrenceId,
    sessionId: target.sessionId,
    paneId: target.paneId,
    revision: 1,
    departure: "pane-closed-seen",
    verdict: "none-running",
    fullyRemoved: true,
    agentProcess: "gone",
    agentIdentified: true,
    coverage: "complete",
    unobservedCount: 0,
    survivors: [],
    zombies: [],
    sampledAt: "2026-09-27T12:00:00.000Z",
    rereadAt: "2026-09-27T12:00:02.000Z",
    ...overrides,
  };
}

const gone: ServerMessage = {
  type: "agent.gone",
  nodeId: target.nodeId,
  agentId: target.agentId,
  sessionId: target.sessionId,
  paneId: target.paneId,
  occurrenceId: target.occurrenceId,
  reason: "pane-closed",
};

function reportKind(store: KillStateStore): string {
  return store.get(target.occurrenceId)?.report?.kind ?? "none";
}

void test("an accepted ack with a due time holds the report pending", () => {
  const timer = new StepTimer();
  const store = createStore(timer);
  startKill(store);
  store.receive(ack({ reportDueMs: REPORT_DUE_MS }));
  assert.deepEqual(store.get(target.occurrenceId)?.report, { kind: "pending", dueAtMs: 1_000 + REPORT_DUE_MS });
  assert.equal(timer.armed, 1);
  assert.deepEqual(killReportView(store.get(target.occurrenceId)), { kind: "pending" });
});

void test("an idle page reaches unavailable on the store's own timer, with no other event", () => {
  const timer = new StepTimer();
  const store = createStore(timer);
  let published = 0;
  store.subscribe(() => {
    published += 1;
  });
  startKill(store);
  store.receive(ack({ reportDueMs: REPORT_DUE_MS }));
  const before = published;
  timer.advance(REPORT_DUE_MS - 1);
  assert.equal(reportKind(store), "pending");
  timer.advance(1);
  assert.deepEqual(store.get(target.occurrenceId)?.report, { kind: "unavailable", reason: "not-received-in-time" });
  assert.equal(published, before + 1);
  assert.equal(timer.armed, 0);
});

void test("departure then report keeps the report, and report then departure keeps it too", () => {
  for (const order of ["departure-first", "report-first"] as const) {
    const timer = new StepTimer();
    const store = createStore(timer);
    startKill(store);
    store.receive(ack({ reportDueMs: REPORT_DUE_MS }));
    if (order === "departure-first") {
      store.receive(gone);
      assert.equal(store.receive(report()), true, order);
    } else {
      assert.equal(store.receive(report()), true, order);
      store.receive(gone);
    }
    const record = store.get(target.occurrenceId);
    assert.equal(record?.status, "departed", order);
    assert.equal(record?.report?.kind, "arrived", order);
    assert.equal(timer.armed, 0, order);
  }
});

void test("a disconnect while a report is pending makes it unavailable and stops the timer", () => {
  const timer = new StepTimer();
  const store = createStore(timer);
  startKill(store);
  store.receive(ack({ reportDueMs: REPORT_DUE_MS }));
  store.receive(gone);
  store.markConnectionLost();
  assert.deepEqual(store.get(target.occurrenceId)?.report, { kind: "unavailable", reason: "connection-lost" });
  assert.equal(store.get(target.occurrenceId)?.status, "departed");
  assert.equal(timer.armed, 0);
  assert.deepEqual(killReportView(store.get(target.occurrenceId)), {
    kind: "unavailable",
    sentence: "process report not received: the connection was lost",
  });
});

void test("a higher revision replaces an arrived report; an equal or lower one does not", () => {
  const store = createStore(new StepTimer());
  startKill(store);
  store.receive(ack({ reportDueMs: REPORT_DUE_MS }));
  store.receive(report({ departure: "not-confirmed", departureReason: "stalled", verdict: "survivors", fullyRemoved: false }));
  store.receive(report({ revision: 2 }));
  const arrived = store.get(target.occurrenceId)?.report;
  assert.equal(arrived?.kind === "arrived" ? arrived.report.revision : undefined, 2);
  store.receive(report({ revision: 1, verdict: "survivors" }));
  store.receive(report({ revision: 2, verdict: "survivors" }));
  const kept = store.get(target.occurrenceId)?.report;
  assert.equal(kept?.kind === "arrived" ? kept.report.verdict : undefined, "none-running");
});

void test("the panel quotes a partial re-read beside its survivors and never claims nothing is running", () => {
  const store = createStore(new StepTimer());
  startKill(store);
  store.receive(ack({ reportDueMs: REPORT_DUE_MS }));
  store.receive(report({
    departure: "not-confirmed",
    departureReason: "feed-unavailable",
    verdict: "survivors",
    fullyRemoved: false,
    agentProcess: "unobserved",
    coverage: "partial",
    rereadReason: "unknown-deadline",
    unobservedCount: 2,
    survivors: [{ pid: 26108, basename: "node.exe", label: "started-by-agent" }],
  }));
  const view = killReportView(store.get(target.occurrenceId));
  assert.ok(view?.kind === "arrived");
  assert.equal(view.verdictLine, "processes still running");
  assert.equal(view.paneLine, "departure not confirmed before the deadline; the feed was unavailable");
  assert.equal(view.partialLine, "coverage is partial: 2 not observed (unknown-deadline)");
  assert.deepEqual(view.survivors, [{ pid: 26108, basename: "node.exe", relation: "started by the agent" }]);
  assert.equal(view.fullyRemoved, false);
  assert.deepEqual(view.gaps, []);
});

void test("nothing running names what the check cannot see, and an unidentified agent adds that gap", () => {
  const store = createStore(new StepTimer());
  startKill(store);
  store.receive(ack({ reportDueMs: REPORT_DUE_MS }));
  store.receive(report({ agentIdentified: false, departure: "pane-exited-seen", fullyRemoved: false }));
  const view = killReportView(store.get(target.occurrenceId));
  assert.ok(view?.kind === "arrived");
  assert.equal(view.verdictLine, "no captured process from this pane is still running");
  assert.equal(view.paneLine, "the pane's process exited; the close was not seen");
  assert.equal(view.agentLine, "agent process not identified; every captured process is gone");
  assert.equal(view.partialLine, null);
  assert.equal(view.gaps.length, 4);
  assert.equal(view.sampledAt, "2026-09-27T12:00:00.000Z");
});
