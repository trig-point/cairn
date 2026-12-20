import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { HerdrDaemonClient } from "@cairn/herdr-client";
import { FleetConnector } from "../src/index.ts";
import type { CorpusInboxPort } from "../src/corpus/inbox-port.ts";
import { fakeSocket } from "./support/fake-socket.mts";
import { fakeObservations } from "./support/fake-observation.mts";

const fixture = JSON.parse(readFileSync(new URL("../../contract/test/fixtures/research-review-wire.json", import.meta.url), "utf8")) as {
  actions: Array<{ action: string; payload: unknown }>;
};

function unusedDaemon(): HerdrDaemonClient {
  return new HerdrDaemonClient({
    nodeId: "research-host", stateFeedUrl: "unix:///unused", callDeadlineMs: 30_000, maxReplyFrameBytes: 1_048_576,
    socketFactory: () => { throw new Error("An unsupported action reached the daemon"); },
  });
}

function connectorFor(socket: ReturnType<typeof fakeSocket>, canonical = false, onDiagnostic: (message: string) => void = () => undefined): FleetConnector {
  const inbox: CorpusInboxPort = {
        list: () => Promise.resolve({ outcome: "listed", entries: [] }),
        promote: () => { throw new Error("unused"); }, discard: () => { throw new Error("unused"); },
      };
  return new FleetConnector({
        onDiagnostic,
        uplinkUrl: "ws://127.0.0.1:1/connector", credential: { nodeId: "research-host", secret: "fixture-secret-value" },
        daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
        session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 65_536, reobserveBudget: 4, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
        feedSource: { nodeId: "research-host", subscribe: () => () => undefined },
        reconnectInitialDelayMs: 60_000, reconnectMaxDelayMs: 60_000,
        socketFactory: () => socket, observationFactory: fakeObservations().factory, daemonClient: unusedDaemon(),
        ...(canonical ? { corpusInbox: inbox } : {}),
      });
}

void test("retired action requests are refused at raw ingress without closing the leg", async () => {
  const socket = fakeSocket();
  const diagnostics: string[] = [];
  const connector = connectorFor(socket, false, (message) => diagnostics.push(message));
  try {
    connector.start();
    socket.open();
    for (const entry of [...fixture.actions, { action: "file.read", payload: null }]) {
      const requestId = "retired:" + entry.action;
      socket.receive(JSON.stringify({ type: "connector.action.request", requestId, nodeId: "research-host", budgetMs: 30_000, fence: 1, daemonGeneration: 1, action: entry.action, payload: null }));
      assert.deepEqual(JSON.parse(socket.sent.at(-1)!), { type: "connector.action.reply", requestId, action: entry.action, outcome: "refused", reason: { code: "unsupported-action" } });
      assert.equal(socket.closedWith, undefined);
      assert.equal(socket.terminated, false);
    }
    const sent = socket.sent.length;
    socket.receive(JSON.stringify({ type: "connector.action.request", requestId: "unknown", nodeId: "research-host", budgetMs: 30_000, fence: 1, daemonGeneration: 1, action: "research.evidence.future", payload: {} }));
    assert.equal(socket.sent.length, sent);
    assert.ok(diagnostics.some((message) => message === "sidecar sent a frame the connector refused"));
    assert.equal(socket.closedWith, undefined);
    assert.equal(socket.terminated, false);
  } finally {
    await connector.stop();
  }
});
