import assert from "node:assert/strict";
import test from "node:test";
import { SIDECAR_AUTH_SUBPROTOCOL } from "@cairn/contract";
import {
fetchJoinDestination,
machineSubprotocols,
JOIN_DETAILS_PATH,
type HostJoinDestination,
type JoinDetailsFetch,
type MachineCredential
} from "@cairn/contract/fleet";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import {
RevocableMachineRegistry,
StaticMachineRegistry,
machineSecretHash,
} from "../src/connector-uplink/registry.ts";
import {
dialOutcome,
startUplink,
upgradeRefusal,
type ResourceRegistrar,
} from "./connector-uplink-harness.mts";
import {
awaitUplinkOperation,
withBoundedUplinkFixture,
} from "./connector-uplink-test-deadline.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "node-a-secret-value-here" };

/** One character is not a base64url quantum, so decoding it throws rather than returning nothing. */
const MALFORMED_MACHINE_SUBPROTOCOL = "cairn-machine.a";

async function startedUplink(register: ResourceRegistrar): Promise<ConnectorUplinkServer> {
  return await startUplink(register, {
    bindHost: "127.0.0.1",
    port: 0,
    verifier: new StaticMachineRegistry([CREDENTIAL]),
    helloTimeoutMs: 2_000,
  });
}

/**
 * The upgrade boundary is reachable by anyone who can open a socket, so a malformed credential has
 * to be a refusal. An exception here is an unauthenticated caller stopping the sidecar.
 */
void test("a malformed machine credential is refused and the uplink stays up", async () => {
  await withBoundedUplinkFixture(startedUplink, async (server) => {
    const { port } = server.address();
    assert.equal(
      await awaitUplinkOperation(
        dialOutcome(port, [SIDECAR_AUTH_SUBPROTOCOL, MALFORMED_MACHINE_SUBPROTOCOL]),
        "malformed credential refusal round trip",
      ),
      "refused",
      "a credential that does not decode is refused at the upgrade",
    );
    assert.equal(
      await awaitUplinkOperation(
        dialOutcome(port, machineSubprotocols(CREDENTIAL.secret)),
        "valid credential admission round trip",
      ),
      "opened",
      "the uplink still admits a well-formed dial after the refusal",
    );
  });
});
import { JoinTestClock,joinExchange } from "./connector-uplink-harness.mts";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";

const JOIN_SECRET = "a new machine secret here";
const JOIN_FRAME = { type: "connector.join", protocolVersion: 29, nodeId: "new-node", machineName: "New machine", os: "linux" };

async function joinFixture(body: (server: ConnectorUplinkServer, clock: JoinTestClock, registry: RevocableMachineRegistry) => Promise<void>, joinDestination?: HostJoinDestination): Promise<void> {
  const clock = new JoinTestClock();
  const registry = new RevocableMachineRegistry();
  await withBoundedUplinkFixture(async (register) => await startUplink(register, {
    bindHost: "127.0.0.1", port: 0, verifier: registry, helloTimeoutMs: TEST_HANG_CEILING_MILLISECONDS,
    joinClock: clock.clock, joinBucket: { take: () => true }, ...(joinDestination === undefined ? {} : { joinDestination }),
  }), async (server) => { await body(server, clock, registry); });
  assert.equal(clock.tasks.size, 0, "shutdown clears every join timer");
}

void test("join accepted exchanges enforce schema, frozen identity, spacing and outcome priority", async () => {
  await joinFixture(async (server, clock, registry) => {
    const port = server.address().port;
    const first = await joinExchange(port, JOIN_SECRET);
    const before = server.pendingJoins.snapshot();
    assert.equal(before.requests.length, 1);
    const pending = before.requests[0]!;
    assert.deepEqual([pending.nodeId, pending.machineName, pending.os, pending.comparisonValue], [JOIN_FRAME.nodeId, JOIN_FRAME.machineName, JOIN_FRAME.os, machineSecretHash(JOIN_SECRET).slice(0, 16).match(/.{4}/gu)!.join("-")]);
    assert.equal(registry.resolve(JOIN_SECRET).kind, "unknown");
    assert.equal((await upgradeRefusal(port, machineSubprotocols(JOIN_SECRET))).statusCode, 403);
    for (const row of [
      { name: "identity change beats spacing", frame: { ...JOIN_FRAME, nodeId: "other-node" }, reason: "join-refused" },
      { name: "accepted dial spacing", frame: JOIN_FRAME, reason: "join-too-soon" },
      { name: "schema validation", frame: {}, reason: "join-refused" },
    ]) {
      assert.equal((await joinExchange(port, JOIN_SECRET, row.frame)).reason, row.reason, row.name);
      assert.deepEqual(server.pendingJoins.snapshot(), before, row.name);
    }
    await clock.advance(2_000);
    assert.deepEqual((await joinExchange(port, JOIN_SECRET, { ...JOIN_FRAME, machineLabel: "New label" }, ["cairn-join-label-v1"])).messages[0], first.messages[0]);
    assert.equal(server.pendingJoins.snapshot().requests[0]?.machineName, "New label");
    registry.applySnapshot({ generation: 1, admitted: [{ nodeId: CREDENTIAL.nodeId, secretHash: machineSecretHash(CREDENTIAL.secret), credentialGeneration: 1 }], revokedHashes: [] });
    for (let index = 0; index < 7; index += 1) assert.equal((await joinExchange(port, `capacity filler secret ${index}`, { ...JOIN_FRAME, nodeId: CREDENTIAL.nodeId })).code, 1000);
    const full = server.pendingJoins.snapshot();
    assert.equal(full.requests.length, 8);
    assert.equal((await joinExchange(port, "ninth capacity secret")).reason, "join-queue-full");
    assert.deepEqual(server.pendingJoins.snapshot(), full);
    registry.applySnapshot({ generation: 1, admitted: [{ nodeId: "different-node", secretHash: machineSecretHash(JOIN_SECRET), credentialGeneration: 1 }], revokedHashes: [] });
    const admitted = await joinExchange(port, JOIN_SECRET);
    assert.equal(admitted.reason, "already-admitted");
  });
});

void test("the uplink serves the host's join details to a member fetch and grants nothing", async () => {
  const UPLINK = ["uplink", "example", "test"].join(".");
  const destination = { hostNodeId: "host", browserOrigin: `https://${["cairn", "example", "test"].join(".")}`, uplinkUrl: `wss://${UPLINK}/connector`, reviewResearchHost: "host", modelGatewayMachine: null };
  const local = (port: number): JoinDetailsFetch => (url, init) => fetch(url.replace(`https://${UPLINK}`, `http://127.0.0.1:${port}`), init);
  await joinFixture(async (served) => {
    await withBoundedUplinkFixture(startedUplink, async (unserved) => {
      const port = served.address().port;
      assert.deepEqual(await fetchJoinDestination(UPLINK, { fetch: local(port) }), destination);
      assert.equal((await fetch(`http://127.0.0.1:${port}${JOIN_DETAILS_PATH}`, { method: "POST" })).status, 404);
      assert.equal(served.pendingJoins.snapshot().requests.length, 0, "reading the details files no join request");
      await assert.rejects(fetchJoinDestination(UPLINK, { fetch: local(unserved.address().port) }), /No join details at/u);
    });
  }, destination);
});
