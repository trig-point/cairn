import assert from "node:assert/strict";
import test from "node:test";
import {
  CONNECTOR_PROTOCOL_VERSION,
  decodeSocketText,
  machineSubprotocols,
  parseSidecarFrame,
  serializeFrame,
  type MachineCredential,
  type SidecarToConnectorFrame,
} from "@cairn/contract/fleet";
import { WebSocket } from "ws";
import { CorpusPublicationStore } from "../src/corpus-publication/store.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { riggedResources, startUplink, uplinkUrlFor } from "./connector-uplink-harness.mts";
import { awaitUplinkOperation, waitForUplinkCondition } from "./connector-uplink-test-deadline.mts";

const CREDENTIAL: MachineCredential = { nodeId: "canonical", secret: "canonical-secret-value-here" };
const CLEAN_SAMPLE = {
  sampleId: 1,
  sampleAgeMilliseconds: 0,
  result: { kind: "clean", commitCheck: "equal", unpublishedCommits: 0, remoteOnlyCommits: 0 },
};

async function riggedCanonicalLeg(store: CorpusPublicationStore) {
  return awaitUplinkOperation(
    riggedResources(async (register) => {
      const server = await startUplink(register, {
        bindHost: "127.0.0.1",
        port: 0,
        verifier: new StaticMachineRegistry([CREDENTIAL]),
        helloTimeoutMs: 2_000,
        keepaliveIntervalMs: 200,
        keepaliveTimeoutMs: 100,
        corpusPublication: store,
      });
      const socket = new WebSocket(uplinkUrlFor(server.address().port), [...machineSubprotocols(CREDENTIAL.secret)]);
      const received: SidecarToConnectorFrame[] = [];
      const closes: number[] = [];
      socket.on("message", (data) => received.push(parseSidecarFrame(decodeSocketText(data))));
      socket.on("close", (code) => closes.push(code));
      socket.on("error", () => undefined);
      register(() => {
        socket.terminate();
      });
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      return { socket, received, closes };
    }),
    "the canonical uplink leg",
  );
}

void test("a canonical control leg's heartbeat sample reaches the store, and a malformed one keeps the leg", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const store = new CorpusPublicationStore({ canonicalNodeId: CREDENTIAL.nodeId });
  let rigged: Awaited<ReturnType<typeof riggedCanonicalLeg>> | undefined;
  try {
    rigged = await riggedCanonicalLeg(store);
    const { socket, received, closes } = rigged.value;
    socket.send(serializeFrame({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf", daemonProtocolVersion: 20 }));
    await waitForUplinkCondition(() => received.some((frame) => frame.type === "connector.hello.ack"), "the hello acknowledgement");

    // Before its first feed frame the leg is not yet control, so its sample is ignored.
    socket.send(JSON.stringify({ type: "connector.heartbeat", nonce: "before", sentAtMilliseconds: 1, corpusPublication: CLEAN_SAMPLE }));
    await waitForUplinkCondition(() => received.some((frame) => frame.type === "connector.heartbeat.ack"), "the first echo");
    assert.deepEqual(store.publication(), { state: "unknown", reason: "canonical-not-connected" });

    socket.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
    await waitForUplinkCondition(
      () => store.publication().state === "unknown" && JSON.stringify(store.evidence()).includes("awaiting-first-report"),
      "the promotion to control",
    );

    socket.send(JSON.stringify({ type: "connector.heartbeat", nonce: "sample", sentAtMilliseconds: 2, corpusPublication: CLEAN_SAMPLE }));
    await waitForUplinkCondition(() => store.evidence().kind === "sample", "the stored sample");
    assert.equal(store.publication().state, "current");

    socket.send(JSON.stringify({ type: "connector.heartbeat", nonce: "malformed", sentAtMilliseconds: 3, corpusPublication: { sampleId: "x" } }));
    await waitForUplinkCondition(
      () => received.some((frame) => frame.type === "connector.heartbeat.ack" && frame.nonce === "malformed") || closes.length > 0,
      "the malformed heartbeat's echo",
    );
    assert.deepEqual(closes, [], "a malformed sample never costs the leg");
    const kept = store.evidence();
    assert.equal(kept.kind, "sample");
    if (kept.kind === "sample") assert.deepEqual([kept.sampleId, kept.result], [CLEAN_SAMPLE.sampleId, CLEAN_SAMPLE.result]);

    socket.terminate();
    await waitForUplinkCondition(() => store.evidence().kind === "no-sample", "the sample cleared with its leg");
    assert.deepEqual(store.publication(), { state: "unknown", reason: "canonical-not-connected" });
  } finally {
    context.mock.timers.reset();
    if (rigged !== undefined) await rigged.release();
  }
});
