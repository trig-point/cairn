import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CONNECTOR_PROTOCOL_VERSION,
  parseConnectorFrame,
  serializeFrame,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedUnsubscribe,
  type MachineCredential,
  type RawFeedEvent,
} from "@cairn/contract/fleet";
import { AgentTestJournal } from "../src/agent-test/journal.ts";
import { FleetConnector } from "../src/connector.ts";
import type { DispatchRosterReader } from "../src/dispatch-roster.ts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket } from "./support/fake-socket.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-test", secret: "node-test-secret-value" };

void test("connector feed drops test agents and single pane events before roster and uplink", (context) => {
  const stateRoot = mkdtempSync(join(tmpdir(), "cairn-conn-filter-"));
  context.after(() => rmSync(stateRoot, { recursive: true, force: true }));
  const journal = new AgentTestJournal({ stateRoot });
  const runDir = join(journal.runsRoot, "run-feed");
  mkdirSync(runDir, { recursive: true });
  journal.recordBeforeOpen("run-feed", runDir);
  journal.recordOpened("run-feed", { workspaceId: "ws-test", paneId: "pane-test", terminalId: "term-test" });

  let emitFeed: FeedEventListener | undefined;
  const feedSource: DaemonFeedSource = {
    nodeId: CREDENTIAL.nodeId,
    subscribe(listener: FeedEventListener): FeedUnsubscribe {
      emitFeed = listener;
      return () => { emitFeed = undefined; };
    },
  };
  const rosterSeen: RawFeedEvent[] = [];
  const fakeRoster = {
    start: () => undefined,
    stop: () => undefined,
    apply: (event: RawFeedEvent) => { rosterSeen.push(event); return event; },
  } as unknown as DispatchRosterReader;
  const socket = fakeSocket();
  const connector = new FleetConnector({
    uplinkUrl: "memory://connector",
    credential: CREDENTIAL,
    daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
    session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 65_536, reobserveBudget: 4, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
    feedSource,
    startAttemptStateRoot: stateRoot,
    dispatchRoster: fakeRoster,
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    socketFactory: () => socket,
    observationFactory: fakeObservations().factory,
  });
  context.after(async () => { await connector.stop(); });
  connector.start();
  socket.open();
  socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0 }));

  emitFeed?.({
    event: "agent.list",
    agents: [
      { pane_id: "pane-test", terminal_id: "term-test", workspace_id: "ws-test", agent: "claude", agent_status: "working" },
      { pane_id: "pane-real", terminal_id: "term-real", workspace_id: "ws-real", agent: "claude", agent_status: "idle" },
    ],
  });
  emitFeed?.({ event: "pane.agent_status_changed", data: { pane_id: "pane-test", workspace_id: "ws-test", agent_status: "working", agent: "claude" } });
  emitFeed?.({ event: "pane.agent_detected", data: { pane_id: "pane-test", workspace_id: "ws-test", agent: "claude" } });
  emitFeed?.({ event: "pane.closed", data: { pane_id: "pane-test", workspace_id: "ws-test" } });
  emitFeed?.({ event: "pane.agent_status_changed", data: { pane_id: "pane-real", workspace_id: "ws-real", agent_status: "done" } });

  assert.equal(rosterSeen.length, 2);
  assert.equal(rosterSeen[0]?.event, "agent.list");
  assert.deepEqual(rosterSeen[0].agents.map((agent) => agent.pane_id), ["pane-real"]);
  assert.equal(rosterSeen[1]?.event, "pane.agent_status_changed");
  assert.equal(rosterSeen[1].data.pane_id, "pane-real");
  const feedFrames = socket.sent.map((text) => parseConnectorFrame(text)).filter((frame) => frame.type === "connector.feed");
  assert.equal(feedFrames.length, 2);
});
