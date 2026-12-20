import assert from "node:assert/strict";
import test from "node:test";
import type { AgentKillReportMessage } from "@cairn/contract";
import type { CapturedPaneProcess, ReReadProcessRow } from "@cairn/contract/fleet";
import type {
  FeedMessageListener,
  FeedSubscription,
  PaneEndedEvent,
  PaneEndedListener,
} from "../src/feed/index.ts";
import {
  KillReportFlow,
  type KillObservationPort,
  type KillReportFeedView,
  type KillReportIdentity,
} from "../src/kill/report-flow.ts";
import type { CaptureEvidence, ReReadEvidence } from "../src/kill/report-verdict.ts";
import { ManualClock } from "./kill-harness.mts";

const DEADLINE_MS = 10_000;
const CAP_MS = 1_000;
const BUDGET_MS = 3_000;
const RETENTION_MS = 10_000;

class FakeReportFeed implements KillReportFeedView {
  readonly #paneListeners = new Set<PaneEndedListener>();
  readonly #messageListeners = new Set<FeedMessageListener>();

  public onPaneEnded(listener: PaneEndedListener): FeedSubscription {
    this.#paneListeners.add(listener);
    return () => {
      this.#paneListeners.delete(listener);
    };
  }

  public subscribe(listener: FeedMessageListener): FeedSubscription {
    this.#messageListeners.add(listener);
    return () => {
      this.#messageListeners.delete(listener);
    };
  }

  public get listenerCount(): number {
    return this.#paneListeners.size + this.#messageListeners.size;
  }

  public paneEnded(event: PaneEndedEvent["event"], occupantOccurrenceIds: readonly string[], paneId = "pane-a"): void {
    for (const listener of [...this.#paneListeners]) {
      listener({ nodeId: "node-1", paneId, event, occupantOccurrenceIds });
    }
  }

  public gone(occurrenceId: string, reason: "pane-closed" | "snapshot-absent" = "pane-closed"): void {
    for (const listener of [...this.#messageListeners]) {
      listener({
        nodeId: "node-1",
        message: {
          type: "agent.gone",
          nodeId: "node-1",
          agentId: "terminal-a",
          sessionId: "session-a",
          paneId: "pane-a",
          occurrenceId,
          reason,
        },
      });
    }
  }
}

type Held<TValue> = Readonly<{ pids?: readonly number[]; resolve(value: TValue): void }>;

class FakeObservationPort implements KillObservationPort {
  public readonly captures: Held<CaptureEvidence>[] = [];
  public readonly rereads: Held<ReReadEvidence>[] = [];

  public captureProcesses(): Promise<CaptureEvidence> {
    const { promise, resolve } = Promise.withResolvers<CaptureEvidence>();
    this.captures.push({ resolve });
    return promise;
  }

  public rereadProcesses(request: Readonly<{ pids: readonly number[] }>): Promise<ReReadEvidence> {
    const { promise, resolve } = Promise.withResolvers<ReReadEvidence>();
    this.rereads.push({ pids: request.pids, resolve });
    return promise;
  }
}

const MEMBERS: readonly CapturedPaneProcess[] = [
  { pid: 10, parentPid: 1, identity: { kind: "valid", startedAtMs: 1_000, basename: "zsh" }, label: "other-process-in-pane" },
  { pid: 11, parentPid: 10, identity: { kind: "valid", startedAtMs: 1_100, basename: "claude" }, label: "agent" },
  { pid: 12, parentPid: 11, identity: { kind: "valid", startedAtMs: 1_200, basename: "node" }, label: "started-by-agent" },
];

const CAPTURE_OK: CaptureEvidence = {
  kind: "ok",
  capture: {
    status: "observed",
    sampledAt: "2026-09-27T21:00:00.000Z",
    shellPid: 10,
    agent: { kind: "identified", pid: 11 },
    processes: MEMBERS,
  },
};

/** Every captured pid gone except those named, which are still running with their start time. */
function rereadWith(runningPids: readonly number[] = []): ReReadEvidence {
  const rows = new Map<number, ReReadProcessRow>();
  for (const member of MEMBERS) {
    const startedAtMs = member.identity.kind === "valid" ? member.identity.startedAtMs : 0;
    rows.set(member.pid, runningPids.includes(member.pid)
      ? { pid: member.pid, kind: "valid", parentPid: 1, startedAtMs, state: "S", basename: "node" }
      : { pid: member.pid, kind: "absent" });
  }
  return { kind: "ok", rows, sampledAt: "2026-09-27T21:00:05.000Z" };
}

const IDENTITY: KillReportIdentity = {
  requestId: "request-1",
  nodeId: "node-1",
  agentId: "terminal-a",
  occurrenceId: "occurrence-1",
  sessionId: "session-a",
  paneId: "pane-a",
  ownerId: "owner-a",
};

type FlowRig = Readonly<{
  flow: KillReportFlow;
  feed: FakeReportFeed;
  port: FakeObservationPort;
  clock: ManualClock;
  reports: AgentKillReportMessage[];
  diagnostics: string[];
  ended: () => number;
  setFeedAvailable(available: boolean): void;
}>;

function flowRig(identity: KillReportIdentity = IDENTITY, shared?: Readonly<{ feed: FakeReportFeed; port: FakeObservationPort; clock: ManualClock }>): FlowRig {
  const feed = shared?.feed ?? new FakeReportFeed();
  const port = shared?.port ?? new FakeObservationPort();
  const clock = shared?.clock ?? new ManualClock();
  const reports: AgentKillReportMessage[] = [];
  const diagnostics: string[] = [];
  let endedCount = 0;
  let feedAvailable = true;
  const flow = new KillReportFlow({
    identity,
    channel: { connection: {}, send: (report) => reports.push(report) },
    report: {
      port,
      feed,
      captureCapMs: CAP_MS,
      observationBudgetMs: BUDGET_MS,
      retentionMs: RETENTION_MS,
      maxCapturedProcesses: 256,
    },
    caller: { sessionKey: { nodeId: "node-1", sessionId: "session-a" }, ownerId: "owner-a", epoch: 1 },
    clock: clock.now,
    timer: clock.schedule,
    deadlineMs: DEADLINE_MS,
    feedAvailable: () => feedAvailable,
    onEnded: () => {
      endedCount += 1;
    },
    onDiagnostic: (message) => diagnostics.push(message),
  });
  return {
    flow,
    feed,
    port,
    clock,
    reports,
    diagnostics,
    ended: () => endedCount,
    setFeedAvailable: (available) => {
      feedAvailable = available;
    },
  };
}

async function settleTurns(): Promise<void> {
  for (let index = 0; index < 3; index += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

/** Capture settled with the given evidence, close written: the flow is in closing. */
async function captured(rig: FlowRig, evidence: CaptureEvidence = CAPTURE_OK): Promise<void> {
  const capturing = rig.flow.capture("claude");
  rig.port.captures[0]?.resolve(evidence);
  await capturing;
  rig.flow.markWritten();
}

/** Accepted, acked, then stalled with every pid still running: report 1 is not-confirmed. */
async function stalledFirstReport(rig: FlowRig): Promise<void> {
  await captured(rig);
  rig.flow.accepted();
  rig.flow.ackSent();
  rig.flow.observeSettlement({ kind: "stalled", evidence: "departure-timeout" });
  rig.port.rereads[0]?.resolve(rereadWith([10, 11, 12]));
  await settleTurns();
}

void test("a confirmation before the close reply is kept, and its report waits for the ack", async () => {
  const rig = flowRig();
  await captured(rig);
  rig.flow.observeSettlement({ kind: "confirmed", departure: "pane-ended" });
  rig.feed.paneEnded("pane.closed", ["occurrence-1"]);
  assert.equal(rig.port.rereads.length, 0, "nothing finalizes before the close is accepted");
  assert.equal(rig.flow.accepted(), DEADLINE_MS + BUDGET_MS);
  assert.deepEqual(rig.port.rereads[0]?.pids, [10, 11, 12]);
  rig.port.rereads[0]?.resolve(rereadWith());
  await settleTurns();
  assert.equal(rig.reports.length, 0, "the report is held until its ack went out");
  rig.flow.ackSent();
  assert.equal(rig.reports.length, 1);
  const report = rig.reports[0];
  assert.equal(report?.revision, 1);
  assert.equal(report?.departure, "pane-closed-seen");
  assert.equal(report?.verdict, "none-running");
  assert.equal(report?.fullyRemoved, true);
  assert.equal(report?.agentProcess, "gone");
  assert.equal(rig.flow.state, "ended");
  assert.equal(rig.feed.listenerCount, 0);
  rig.flow.ackSent();
  assert.equal(rig.reports.length, 1, "a second ackSent sends nothing");
});

void test("a stall, then a confirmation inside the cap, sends revision 2 with a fresh re-read", async () => {
  const rig = flowRig();
  await stalledFirstReport(rig);
  assert.deepEqual(rig.reports[0]?.survivors.map((survivor) => survivor.pid), [10, 11, 12]);
  rig.clock.advance(RETENTION_MS - 1);
  rig.flow.observeSettlement({ kind: "confirmed", departure: "snapshot-absent" });
  rig.port.rereads[1]?.resolve(rereadWith([12]));
  await settleTurns();
  assert.equal(rig.reports.length, 2);
  const revision = rig.reports[1];
  assert.equal(revision?.revision, 2);
  assert.equal(revision?.departure, "snapshot-absent");
  assert.deepEqual(revision?.survivors, [{ pid: 12, basename: "node", label: "started-by-agent" }]);
  rig.feed.gone("occurrence-1");
  await settleTurns();
  assert.equal(rig.reports.length, 2, "there is never a third report");
});

void test("an unobserved capture with permanent feed loss reports once at the flow's own timer", async () => {
  const rig = flowRig();
  await captured(rig, { kind: "unobserved", reason: "observation-busy" });
  rig.flow.accepted();
  rig.flow.ackSent();
  rig.setFeedAvailable(false);
  rig.clock.advance(DEADLINE_MS - 1);
  assert.equal(rig.reports.length, 0);
  rig.clock.advance(1);
  assert.equal(rig.reports.length, 1);
  const report = rig.reports[0];
  assert.equal(report?.departure, "not-confirmed");
  assert.equal(report?.departureReason, "feed-unavailable");
  assert.equal(report?.verdict, "not-observed");
  assert.equal(report?.captureReason, "observation-busy");
  assert.equal(rig.port.rereads.length, 0, "an unobserved capture sends no re-read");
  rig.clock.advance(RETENTION_MS);
  assert.equal(rig.reports.length, 1);
  assert.equal(rig.flow.state, "ended");
});

const A1_REASONS = [
  "unknown-deadline",
] as const;

void test("every re-read that is not a complete ok read yields one report with no pid classified", async () => {
  for (const reason of A1_REASONS) {
    const rig = flowRig();
    await captured(rig);
    rig.flow.observeSettlement({ kind: "confirmed", departure: "pane-ended" });
    rig.feed.paneEnded("pane.closed", ["occurrence-1"]);
    rig.flow.accepted();
    rig.flow.ackSent();
    rig.port.rereads[0]?.resolve({ kind: "failed", reason });
    await settleTurns();
    assert.equal(rig.reports.length, 1, reason);
    const report = rig.reports[0];
    assert.equal(report?.coverage, "partial", reason);
    assert.equal(report?.unobservedCount, 3, reason);
    assert.deepEqual(report?.survivors, [], reason);
    assert.equal(report?.verdict, "not-fully-observed", reason);
    assert.equal(report?.agentProcess, "unobserved", reason);
    assert.equal(report?.rereadReason, reason);
    assert.equal(report?.departure, "pane-closed-seen", `${reason}: the pane line is kept`);
    assert.equal(rig.flow.state, "ended", reason);
  }
});

void test("kill sampling logs capture and reread evidence", async () => {
  const rig = flowRig();
  await captured(rig);
  assert.deepEqual(JSON.parse(rig.diagnostics[0] ?? "null"), {
    action: "kill-capture", requestId: "request-1", agentKind: "claude", evidence: CAPTURE_OK,
  });
  rig.flow.accepted();
  rig.flow.ackSent();
  rig.flow.observeSettlement({ kind: "confirmed", departure: "pane-ended" });
  rig.port.rereads[0]?.resolve(rereadWith());
  await settleTurns();
  assert.deepEqual(JSON.parse(rig.diagnostics[1] ?? "null"), {
    action: "kill-reread", requestId: "request-1", evidence: {
      kind: "ok", rows: MEMBERS.map((member) => ({ pid: member.pid, kind: "absent" })),
      sampledAt: "2026-09-27T21:00:05.000Z",
    },
  });
});
