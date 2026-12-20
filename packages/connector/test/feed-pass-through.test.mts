import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONNECTOR_PROTOCOL_VERSION, parseConnectorFrame, parseRawFeedEvent, serializeFrame,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedSourceLifecycle,
  type FeedUnsubscribe,
  type MachineCredential,
} from "@cairn/contract/fleet";
import { parseHerdrFeedEvent } from "@cairn/herdr-client";
import { FleetConnector } from "../src/index.ts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket } from "./support/fake-socket.mts";

const CREDENTIAL: MachineCredential = {
  nodeId: "node-a",
  secret: "node-a-secret-value-here",
};

class CapturedFeedSource implements DaemonFeedSource {
  public readonly nodeId = CREDENTIAL.nodeId;
  private listener: FeedEventListener | undefined;
  private lifecycle: FeedSourceLifecycle | undefined;

  public subscribe(
    listener: FeedEventListener,
    lifecycle: FeedSourceLifecycle,
  ): FeedUnsubscribe {
    this.listener = listener;
    this.lifecycle = lifecycle;
    return () => {
      if (this.listener === listener) {
        this.listener = undefined;
        this.lifecycle = undefined;
      }
    };
  }

  public emit(event: Parameters<FeedEventListener>[0]): void {
    this.listener?.(event);
  }
}

void test("connector.feed forwards the captured daemon agent field unchanged", async () => {
  const capturedReply = JSON.parse(
    await readFile(new URL("../../herdr-client/test/fixtures/read-345-r2-agent-list.json", import.meta.url), "utf8"),
  ) as { result: Record<string, unknown> };
  // The probe's finished turn on Herdr 0.9.5, so the field rides the whole connector path.
  capturedReply.result.agents = (capturedReply.result.agents as Record<string, unknown>[])
    .map((agent, index) => index === 0 ? { ...agent, agent_status: "done", completion_seq: 4785 } : agent);
  const capturedEvent = parseHerdrFeedEvent(capturedReply);
  assert.ok(capturedEvent !== undefined);
  assert.equal(capturedEvent.event, "agent.list");
  assert.equal(capturedEvent.agents[0]?.completion_seq, 4785);
  for (const directorRole of [undefined, true] as const) {
    const feedSource = new CapturedFeedSource();
    const socket = fakeSocket();
    const stateRoot = await mkdtemp(join(tmpdir(), "cairn-feed-"));
    let coverageReads = 0;
    const generations: Array<number | undefined> = [];
    const connector = new FleetConnector({
      uplinkUrl: "memory://connector",
      credential: CREDENTIAL,
      daemon: {
        clientSocketPath: "/unused",
        protocolVersion: 20,
        forkCommit: "8504e5cf",
        helloTimeoutMs: 1_000,
        maxFrameBytes: 4_194_304,
      },
      session: {
        defaultGeometry: { width: 120, height: 40 },
        maxPendingFrames: 8,
        maxPendingBytes: 65_536,
        reobserveBudget: 4,
        reobserveWindowMs: 60_000,
        baselineTimeoutMs: 1_000,
      },
      feedSource,
      startAttemptStateRoot: stateRoot,
      geminiGatewayCoverage: () => { coverageReads += 1; return { served: true, baseUrl: undefined }; },
      daemonClient: { request: (_node, method, _params, _expected, options) => {
        if (method === "pane.get") generations.push(options?.expectedGeneration);
        return Promise.reject(new Error("pane unavailable"));
      } },
      reconnectInitialDelayMs: 60_000,
      reconnectMaxDelayMs: 60_000,
      socketFactory: () => socket,
      observationFactory: fakeObservations().factory,
    });

    try {
      connector.start();
      socket.open();
      socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0, ...(directorRole ? { directorRole } : {}) }));
      const hello = parseConnectorFrame(socket.sent[0]!);
      assert.equal(hello.type, "connector.hello");
      connector.daemonGenerationChanged(1);
      feedSource.emit(capturedEvent);
      assert.equal(coverageReads, 0);

      const connectorFeedFrame = socket.sent
        .map((frameText) => parseConnectorFrame(frameText))
        .find((frame) => frame.type === "connector.feed");
      assert.ok(connectorFeedFrame !== undefined);
      assert.equal(connectorFeedFrame.type, "connector.feed");
      assert.deepEqual(connectorFeedFrame.event, { ...capturedEvent, fresh: true });
      feedSource.emit({
        ...capturedEvent, agents: capturedEvent.agents.map(agent => ({ ...agent, role: "director", parent_agent_id: "parent" })),
      });
      const roleFrame = parseConnectorFrame(socket.sent.at(-1)!);
      assert.equal(roleFrame.type, "connector.feed");
      const listing = parseRawFeedEvent(roleFrame.event);
      assert.equal(listing.event, "agent.list");
      assert.deepEqual(listing.agents.map(agent => [agent.role, agent.parent_agent_id]),
        capturedEvent.agents.map(() => [directorRole ? "director" : "orchestrator", directorRole ? "parent" : undefined]));
      assert.equal(hello.directorRole, true);
      if (process.platform === "darwin" || process.platform === "linux") {
        const gemini = { ...capturedEvent, agents: capturedEvent.agents.slice(0, 1).map(agent => ({ ...agent, agent: "agy" })) };
        feedSource.emit(gemini);
        connector.daemonGenerationChanged(2);
        assert.deepEqual(generations, [1]);
        feedSource.emit(gemini);
        assert.deepEqual(generations, [1, 2]);
      }
    } finally {
      await connector.stop();
      await rm(stateRoot, { recursive: true, force: true });
    }
  }
});
