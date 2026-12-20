import assert from "node:assert/strict";
import test from "node:test";
import {
  CONNECTOR_PROTOCOL_VERSION,
  machineSubprotocols,
  type MachineCredential,
} from "@cairn/contract/fleet";
import { FeedConsumer } from "../src/feed/consumer.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import {
  openUplinkSocket,
  startUplink,
} from "./connector-uplink-harness.mts";
import {
  awaitUplinkOperation,
  withBoundedUplinkFixture,
} from "./connector-uplink-test-deadline.mts";
import {
  CLAUDE_APPROVAL_SCREEN,
  PLAIN_SHELL_SCREEN,
  RecordingQuestionObserver,
  ScriptedPaneReader,
  lastAgentState,
  rawAgent,
  withFakeClock,
} from "./feed-question-harness.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "node-a-secret-value-here" };
const AGENT_ID = "terminal-a";
const PANE_ID = "pane-a";

/**
 * Turns of the event loop rather than a wait, because the clock inside this test is a fake and the
 * frames still travel over a real socket. A read that only a discovery timer could produce cannot
 * appear here, which is what makes the repaint the only explanation for one.
 */
async function untilDelivered(condition: () => boolean): Promise<boolean> {
  for (let round = 0; round < 500; round += 1) {
    if (condition()) {
      return true;
    }
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
  return condition();
}

/**
 * A remote pane's repaint counter has to survive the whole path, not just the parser: the daemon
 * sends it, the connector's leg carries it, the uplink parses it, and only then does the consumer
 * get to notice that a waiting pane repainted and re-read it.
 */
void test("a state_change_seq change from a remote machine re-reads the waiting pane", async () => {
  await withBoundedUplinkFixture(
    async (register) => {
      const server = await startUplink(register, {
        bindHost: "127.0.0.1",
        port: 0,
        verifier: new StaticMachineRegistry([CREDENTIAL]),
        helloTimeoutMs: 2_000,
      });
      const reader = new ScriptedPaneReader();
      const observer = new RecordingQuestionObserver();
      const messages: Parameters<Parameters<FeedConsumer["subscribe"]>[0]>[0][] = [];
      const consumer = new FeedConsumer([server.feedSourceFor(CREDENTIAL.nodeId)], {
        heartbeatSilenceMs: 60_000,
        question: { observer, reader, paneReadLines: 80 },
      });
      register(() => {
        consumer.close();
      });
      consumer.subscribe((message) => messages.push(message));
      const socket = await awaitUplinkOperation(
        openUplinkSocket(
          register,
          server.address().port,
          machineSubprotocols(CREDENTIAL.secret),
        ),
        "remote pane reread control socket open",
      );
      const send = (frame: unknown): void => socket.send(JSON.stringify(frame));
      send({
        type: "connector.hello",
        protocolVersion: CONNECTOR_PROTOCOL_VERSION,
        forkCommit: "8504e5cf",
        daemonProtocolVersion: 20,
      });
      send({ type: "connector.feed.status", status: "feed-available" });
      return { reader, messages, send };
    },
    async ({ reader, messages, send }) => {
      const waitingAgent = (stateChangeSeq: number) => ({
        event: "agent.list",
        agents: [rawAgent("a", { agent_status: "blocked", state_change_seq: stateChangeSeq })],
      });

      await awaitUplinkOperation(
        withFakeClock(async () => {
        reader.screens.set(PANE_ID, PLAIN_SHELL_SCREEN);
        send({ type: "connector.feed", event: waitingAgent(7) });
        assert.equal(
          await untilDelivered(() => lastAgentState(messages, AGENT_ID) !== undefined),
          true,
          "the waiting snapshot crossed the uplink",
        );
        const readsBeforeRepaint = reader.requestCountFor(PANE_ID);

        reader.screens.set(PANE_ID, CLAUDE_APPROVAL_SCREEN);
        send({ type: "connector.feed", event: waitingAgent(8) });

        assert.equal(
          await untilDelivered(() => reader.requestCountFor(PANE_ID) > readsBeforeRepaint),
          true,
          "the repaint triggered a fresh read of the remote pane",
        );
        assert.equal(
          await untilDelivered(() => lastAgentState(messages, AGENT_ID)?.state === "question"),
          true,
          "the question the fresh read found reached the consumer",
        );
        assert.equal(
          lastAgentState(messages, AGENT_ID)?.questionId !== null,
          true,
          "the re-read carries the question it found on the remote pane",
        );
        }),
        "remote pane reread round trip",
      );
    },
  );
});
