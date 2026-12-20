import assert from "node:assert/strict";
import test from "node:test";
import {
  parseClientMessage,
  type AgentKillAckMessage,
  type AgentKillMessage,
  type AgentKillReportMessage,
  type ErrorMessage,
} from "@cairn/contract";
import type {
  FeedMessageListener,
  FeedSubscription,
  PaneEndedListener,
} from "../src/feed/index.ts";
import { SessionKillHandler, type KillReportChannel } from "../src/kill/index.ts";
import type { KillObservationPort, KillReportFeedView } from "../src/kill/report-flow.ts";
import type { CaptureEvidence, ReReadEvidence } from "../src/kill/report-verdict.ts";
import {
  claimLease,
  createKillFixture,
  KILL_DEADLINE_MS,
  killRequestFor,
  NODE_ID,
  rawAgent,
  type CloseBehaviour,
  type KillFixture,
} from "./kill-harness.mts";

const OWNER = "owner-a";
const CAP_MS = 1_000;
const BUDGET_MS = 3_000;

type HeldCapture = Readonly<{ agentKind: string; resolve(evidence: CaptureEvidence): void }>;

class HeldObservationPort implements KillObservationPort {
  public readonly captures: HeldCapture[] = [];
  public readonly rereads: Array<(evidence: ReReadEvidence) => void> = [];

  public captureProcesses(request: Readonly<{ agentKind: string }>): Promise<CaptureEvidence> {
    const { promise, resolve } = Promise.withResolvers<CaptureEvidence>();
    this.captures.push({ agentKind: request.agentKind, resolve });
    return promise;
  }

  public rereadProcesses(): Promise<ReReadEvidence> {
    const { promise, resolve } = Promise.withResolvers<ReReadEvidence>();
    this.rereads.push(resolve);
    return promise;
  }
}

/** Counts live listeners, so a test can see that a dropped flow let go of the feed. */
class CountingReportFeed implements KillReportFeedView {
  public live = 0;
  readonly #inner: KillReportFeedView;

  public constructor(inner: KillReportFeedView) {
    this.#inner = inner;
  }

  public onPaneEnded(listener: PaneEndedListener): FeedSubscription {
    return this.#counted(this.#inner.onPaneEnded(listener));
  }

  public subscribe(listener: FeedMessageListener): FeedSubscription {
    return this.#counted(this.#inner.subscribe(listener));
  }

  #counted(remove: FeedSubscription): FeedSubscription {
    this.live += 1;
    let removed = false;
    return () => {
      if (!removed) {
        removed = true;
        this.live -= 1;
      }
      remove();
    };
  }
}

type ReportRig = Readonly<{
  fixture: KillFixture;
  handler: SessionKillHandler;
  observations: HeldObservationPort;
  feed: CountingReportFeed;
  reports: AgentKillReportMessage[];
  channel: KillReportChannel;
  epoch: number;
  message(overrides?: Record<string, unknown>): AgentKillMessage;
}>;

function reportRig(behaviours: readonly CloseBehaviour[] = [], capturesProcessesOnClose = false): ReportRig {
  const fixture = createKillFixture({ behaviours });
  fixture.source.open(1);
  fixture.source.list([rawAgent("a")]);
  const epoch = claimLease(fixture, "session-a", OWNER);
  const observations = new HeldObservationPort();
  const feed = new CountingReportFeed(fixture.consumer);
  const handler = new SessionKillHandler({
    feed: fixture.consumer,
    leases: fixture.leases,
    port: fixture.port,
    deadlineMs: KILL_DEADLINE_MS,
    report: {
      port: observations,
      feed,
      captureCapMs: CAP_MS,
      capturesProcessesOnClose: () => capturesProcessesOnClose,
      observationBudgetMs: BUDGET_MS,
      retentionMs: KILL_DEADLINE_MS,
      maxCapturedProcesses: 256,
    },
    clock: fixture.clock.now,
    timer: fixture.clock.schedule,
  });
  const reports: AgentKillReportMessage[] = [];
  return {
    fixture,
    handler,
    observations,
    feed,
    reports,
    channel: { connection: {}, send: (report) => reports.push(report) },
    epoch,
    message: (overrides = {}) => {
      const parsed = parseClientMessage(killRequestFor(fixture.consumer, "terminal-a", epoch, overrides));
      if (parsed.type !== "agent.kill") {
        throw new Error("expected an agent.kill message");
      }
      return parsed;
    },
  };
}

const CAPTURE_OK: CaptureEvidence = {
  kind: "ok",
  capture: {
    status: "observed",
    sampledAt: "2026-09-27T21:00:00.000Z",
    shellPid: 10,
    agent: { kind: "identified", pid: 11 },
    processes: [
      { pid: 10, parentPid: 1, identity: { kind: "valid", startedAtMs: 1_000, basename: "zsh" }, label: "other-process-in-pane" },
      { pid: 11, parentPid: 10, identity: { kind: "valid", startedAtMs: 1_100, basename: "claude" }, label: "agent" },
    ],
  },
};

const ALL_GONE: ReReadEvidence = {
  kind: "ok",
  rows: new Map([[10, { pid: 10, kind: "absent" }], [11, { pid: 11, kind: "absent" }]]),
  sampledAt: "2026-09-27T21:00:05.000Z",
};

async function settleTurns(): Promise<void> {
  for (let index = 0; index < 3; index += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

function ackOf(response: AgentKillAckMessage | ErrorMessage): AgentKillAckMessage {
  if (response.type !== "agent.kill.ack") {
    throw new Error(`expected an ack, got ${response.type} ${"code" in response ? response.code : ""}`);
  }
  return response;
}

void test("the handler returns before confirmation, and the report follows the ack once the agent departs", async () => {
  const rig = reportRig();
  try {
    const pending = rig.handler.handleClientMessage(rig.message(), OWNER, rig.fixture.stalledSenderFor(OWNER), rig.channel);
    rig.observations.captures[0]?.resolve(CAPTURE_OK);
    const ack = ackOf(await pending);
    assert.equal(rig.reports.length, 0);
    rig.handler.ackSent(rig.channel.connection, OWNER, ack);
    rig.fixture.source.closePane("pane-a");
    rig.observations.rereads[0]?.(ALL_GONE);
    await settleTurns();
    assert.equal(rig.reports.length, 1);
    assert.equal(rig.reports[0]?.departure, "pane-closed-seen");
    assert.equal(rig.reports[0]?.fullyRemoved, true);
    assert.equal(rig.handler.reportFlowCount, 0);
    assert.equal(rig.feed.live, 0);
  } finally {
    rig.handler.close();
    rig.fixture.close();
  }
});

void test("an unknown daemon result keeps today's ack, with no reportDueMs and no report", async () => {
  const rig = reportRig();
  rig.fixture.port.push((context) => context.attemptWrite() ?? { kind: "failed", message: "socket closed" });
  try {
    const pending = rig.handler.handleClientMessage(rig.message(), OWNER, rig.fixture.stalledSenderFor(OWNER), rig.channel);
    rig.observations.captures[0]?.resolve(CAPTURE_OK);
    const ack = ackOf(await pending);
    assert.equal(ack.daemonResult, "unknown");
    assert.equal(ack.reportDueMs, undefined);
    assert.equal(rig.handler.reportFlowCount, 0);
  } finally {
    rig.handler.close();
    rig.fixture.close();
  }
});

void test("a lease lost during the capture is refused as today, with no report", async () => {
  const rig = reportRig();
  try {
    const pending = rig.handler.handleClientMessage(rig.message(), OWNER, rig.fixture.stalledSenderFor(OWNER), rig.channel);
    rig.fixture.leases.release({ nodeId: NODE_ID, sessionId: "session-a" }, OWNER, rig.epoch, "release-a");
    rig.observations.captures[0]?.resolve(CAPTURE_OK);
    const response = await pending;
    assert.equal(response.type === "error" ? response.code : response.type, "no-lease");
    assert.equal(rig.fixture.port.writeCount, 0);
    assert.equal(rig.handler.reportFlowCount, 0);
  } finally {
    rig.handler.close();
    rig.fixture.close();
  }
});

void test("pre-close evidence replaces only late captures and leaves missing and failed captures unobserved", async () => {
  assert.ok(CAPTURE_OK.kind === "ok");
  const capture = { ...CAPTURE_OK.capture, agent: { kind: "unknown" as const, reason: "unknown-kind" as const } };
  for (const scenario of ["gone", "original", "missing-capture", "failed-capture", "not-late"] as const) {
    const rig = reportRig();
    rig.fixture.port.push(context => context.attemptWrite() ?? {
      kind: "accepted", ...(scenario === "missing-capture" ? {} : { processCapture: scenario === "failed-capture"
        ? { status: "unobserved", sampledAt: capture.sampledAt, reason: "table-timeout", diagnostic: [] }
        : scenario === "original" ? { ...capture, processes: capture.processes.slice(0, 1) } : capture }),
    });
    try {
      const pending = rig.handler.handleClientMessage(rig.message(), OWNER, rig.fixture.stalledSenderFor(OWNER), rig.channel);
      if (["original", "not-late"].includes(scenario)) rig.observations.captures[0]?.resolve(scenario === "original" ? CAPTURE_OK : { kind: "unobserved", reason: "unsupported" });
      else rig.fixture.clock.advance(CAP_MS);
      const ack = ackOf(await pending);
      rig.handler.ackSent(rig.channel.connection, OWNER, ack);
      rig.fixture.source.list([]);
      const rows = new Map(ALL_GONE.kind === "ok" ? ALL_GONE.rows : []);
      if (scenario === "original") rows.set(11, { pid: 11, kind: "valid", parentPid: 10, startedAtMs: 1_100, basename: "claude" });
      rig.observations.rereads[0]?.({ kind: "ok", rows, sampledAt: "2026-09-27T21:00:05.000Z" });
      await settleTurns();
      const report = rig.reports[0];
      assert.equal(report?.fullyRemoved, scenario === "gone", scenario);
      assert.equal(report?.verdict, scenario === "gone" ? "none-running" : scenario === "original" ? "survivors" : "not-observed", scenario);
    } finally {
      rig.handler.close();
      rig.fixture.close();
    }
  }
});

void test("a connector that captures on close supplies the stop report's only pre-close process list", async () => {
  assert.ok(CAPTURE_OK.kind === "ok");
  for (const processCapture of [CAPTURE_OK.capture, undefined]) {
    const rig = reportRig([], true);
    rig.fixture.port.push(context => {
      assert.equal(context.request.extraCaptureBudgetMs, CAP_MS);
      return context.attemptWrite() ?? { kind: "accepted", ...(processCapture === undefined ? {} : { processCapture }) };
    });
    try {
      const pending = rig.handler.handleClientMessage(rig.message(), OWNER, rig.fixture.stalledSenderFor(OWNER), rig.channel);
      await settleTurns();
      assert.equal(rig.observations.captures.length, 0);
      const ack = ackOf(await pending);
      rig.handler.ackSent(rig.channel.connection, OWNER, ack);
      rig.fixture.source.list([]);
      assert.equal(rig.observations.rereads.length, processCapture === undefined ? 0 : 1);
      rig.observations.rereads[0]?.(ALL_GONE);
      await settleTurns();
      assert.deepEqual(
        [rig.reports[0]?.verdict, rig.reports[0]?.coverage, rig.reports[0]?.fullyRemoved],
        processCapture === undefined ? ["not-observed", "partial", false] : ["none-running", "complete", true],
      );
    } finally {
      rig.handler.close();
      rig.fixture.close();
    }
  }
});


void test("an in-flight close with an extended deadline does not stall at the original deadline", async () => {
  const rig = reportRig([], true);
  const close = Promise.withResolvers<void>();
  const stalled: unknown[] = [];
  rig.fixture.port.push(async context => {
    const refusal = context.attemptWrite(KILL_DEADLINE_MS + CAP_MS);
    if (refusal !== undefined) return refusal;
    await close.promise;
    return { kind: "accepted" };
  });
  try {
    const pending = rig.handler.handleClientMessage(rig.message(), OWNER, message => stalled.push(message), rig.channel);
    await settleTurns();
    rig.fixture.clock.advance(KILL_DEADLINE_MS);
    assert.deepEqual(stalled, []);
    close.resolve();
    const ack = ackOf(await pending);
    assert.equal(ack.reportDueMs, CAP_MS + BUDGET_MS);
  } finally {
    rig.handler.close();
    rig.fixture.close();
  }
});
