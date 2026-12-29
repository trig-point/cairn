import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentKillReportMessage, ServerMessage } from "@cairn/contract";
import { FeedConsumer } from "../src/feed/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { SessionKillHandler } from "../src/kill/index.ts";
import type { KillObservationPort } from "../src/kill/report-flow.ts";
import type { CaptureEvidence, ReReadEvidence } from "../src/kill/report-verdict.ts";
import { FeedLeaseRouterController } from "../src/router/index.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import {
  acceptClose,
  FakeKillPort,
  KILL_DEADLINE_MS,
  ManualClock,
  NODE_ID,
  rawAgent,
  ScriptedFeedSource,
} from "./kill-harness.mts";

const OWNER = "kill-owner";

class HeldObservationPort implements KillObservationPort {
  public readonly reread = Promise.withResolvers<ReReadEvidence>();

  public captureProcesses({ agentKind }: Parameters<KillObservationPort["captureProcesses"]>[0]): Promise<CaptureEvidence> {
    assert.equal(agentKind, "gemini");
    return Promise.resolve({
      kind: "ok",
      capture: {
        status: "observed",
        shellPid: 9,
        agent: { kind: "identified", pid: 10, provider: "antigravity" },
        processes: [
          { pid: 10, parentPid: 9, identity: { kind: "valid", startedAtMs: 1_000, basename: "agy" }, label: "agent" },
        ],
      },
    });
  }

  public rereadProcesses(): Promise<ReReadEvidence> {
    return this.reread.promise;
  }
}

const ALL_GONE: ReReadEvidence = {
  kind: "ok",
  rows: new Map([[10, { pid: 10, kind: "absent" }]]),
  sampledAt: "2026-09-27T21:00:05.000Z",
};

function routerRig() {
  const source = new ScriptedFeedSource(NODE_ID);
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 60_000 });
  const leases = new LeaseRegistry({ ttlMs: 60_000 });
  const clock = new ManualClock();
  const observations = new HeldObservationPort();
  const killHandler = new SessionKillHandler({
    feed: consumer,
    leases,
    port: new FakeKillPort([], acceptClose),
    deadlineMs: KILL_DEADLINE_MS,
    report: {
      port: observations,
      feed: consumer,
      captureCapMs: 1_000,
      observationBudgetMs: 3_000,
      retentionMs: KILL_DEADLINE_MS,
      maxCapturedProcesses: 256,
    },
    clock: clock.now,
    timer: clock.schedule,
  });
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, { killHandler });
  source.open(1);
  source.list([rawAgent("a", { agent: "agy" })]);
  const killDisposition = controller.createDispositionTable()["agent.kill"];
  assert.equal(killDisposition.kind, "handler");
  const granted = leases.claim({ nodeId: NODE_ID, sessionId: "session-a" }, OWNER, "claim-a");
  assert.equal(granted.type, "lease.granted");
  const record = consumer.lookupKillTarget(NODE_ID, "terminal-a");
  assert.ok(record);
  return {
    source,
    controller,
    observations,
    kill: async (context: RouterHandlerContext): Promise<void> => await killDisposition.handle({
      type: "agent.kill",
      requestId: "kill-report",
      nodeId: NODE_ID,
      sessionId: "session-a",
      agentId: "terminal-a",
      occurrenceId: record.occurrenceId,
      paneId: record.paneId,
      epoch: granted.epoch,
    }, context),
    close: () => { leases.disconnect(OWNER); controller.close(); consumer.close(); },
  };
}

void test("the report reaches the asking connection after its ack", async () => {
  const rig = routerRig();
  try {
    const messages: ServerMessage[] = [];
    const receipt = Promise.withResolvers<AgentKillReportMessage>();
    const context: RouterHandlerContext = {
      ownerId: OWNER, inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS, nodeIdDefault: NODE_ID, version: 6, peerCapabilities: [],
      send: (message) => {
        messages.push(message);
        if (message.type === "agent.kill.report") receipt.resolve(message);
      },
      sendWithCompletion: () => Promise.resolve(), terminate: () => undefined,
    };
    rig.controller.openConnection(context);
    await rig.kill(context);
    rig.source.closePane("pane-a");
    rig.observations.reread.resolve(ALL_GONE);
    assert.deepEqual(await receipt.promise.then(({ agentProvider, agentProcess }) => [agentProvider, agentProcess]), ["antigravity", "gone"]);
    const killMessages = messages.filter((message) => message.type.startsWith("agent.kill"));
    assert.deepEqual(killMessages.map((message) => message.type), ["agent.kill.ack", "agent.kill.report"]);
    const ack = killMessages[0];
    assert.ok(ack?.type === "agent.kill.ack" && ack.reportDueMs !== undefined);
  } finally {
    rig.close();
  }
});
