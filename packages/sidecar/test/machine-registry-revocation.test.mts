import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type WebSocket from "ws";
import {
  CONNECTOR_CLOSE_REVOKED_CODE,
  CONNECTOR_CLOSE_REVOKED_REASON,
  CONNECTOR_PROTOCOL_VERSION,
  FLEET_REFUSAL_HEADER,
  FLEET_REFUSAL_REVOKED,
  machineSubprotocols,
  serializeFrame,
} from "@cairn/contract/fleet";
import { FeedConsumer, type AgentFeedMessage, type DaemonFeedSource } from "../src/feed/index.ts";
import type { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import {
  MemoryRevocationStore,
  RevocableMachineRegistry,
} from "../src/connector-uplink/registry.ts";
import {
  MachineRegistryReloader,
  readMachineRegistryCredential,
  type FleetReloadEffects,
  type MachineRegistryRow,
} from "../src/connector-uplink/registry-reload.ts";
import {
  dialOutcome,
  openUplinkSocket,
  startUplink,
  upgradeRefusal,
  waitFor,
  type ResourceRegistrar,
} from "./connector-uplink-harness.mts";
import { withBoundedUplinkFixture } from "./connector-uplink-test-deadline.mts";

const LOCAL_NODE_ID = "local-daemon";
const A_SECRET = "node-a-secret-value-here";
const B_SECRET = "node-b-secret-value-here";
const B_SECOND_SECRET = "node-b-second-secret-here";

/** What a close carried, read off the socket rather than inferred from the leg going away. */
type ObservedClose = Readonly<{ code: number; reason: string }>;

type FleetWorld = Readonly<{
  uplink: ConnectorUplinkServer;
  consumer: FeedConsumer;
  reload: (rows: readonly MachineRegistryRow[]) => Promise<void>;
  /** Starts a reload and hands back a gate, so a dial can arrive while the commit is in flight. */
  reloadHoldingCommit: (rows: readonly MachineRegistryRow[]) => Promise<HeldReload>;
  published: AgentFeedMessage[];
  rows: Readonly<Record<"a" | "b" | "b2", MachineRegistryRow>>;
  register: ResourceRegistrar;
  diagnostics: string[];
}>;

type HeldReload = Readonly<{ release: () => void; settled: Promise<void> }>;

/** A local daemon source that is always available, so it stands in for the machine the sidecar runs on. */
function localSource(): DaemonFeedSource {
  return {
    nodeId: LOCAL_NODE_ID,
    subscribe: (_listener, lifecycle) => {
      lifecycle.open(1);
      return () => undefined;
    },
  };
}

async function buildFleet(register: ResourceRegistrar): Promise<FleetWorld> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-fleet-revocation-"));
  register(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const rows = {
    a: { nodeId: "node-a", credentialPath: join(directory, "a.json") },
    b: { nodeId: "node-b", credentialPath: join(directory, "b.json") },
    b2: { nodeId: "node-b", credentialPath: join(directory, "b2.json") },
  } as const;
  await writeFile(rows.a.credentialPath, JSON.stringify({ nodeId: "node-a", secret: A_SECRET }), "utf8");
  await writeFile(rows.b.credentialPath, JSON.stringify({ nodeId: "node-b", secret: B_SECRET }), "utf8");
  await writeFile(
    rows.b2.credentialPath,
    JSON.stringify({ nodeId: "node-b", secret: B_SECOND_SECRET }),
    "utf8",
  );

  const diagnostics: string[] = [];
  const registry = new RevocableMachineRegistry();
  const backingStore = new MemoryRevocationStore();
  let holdNextCommit: (() => void) | undefined;
  let announceCommitEntered: (() => void) | undefined;
  const store = {
    read: () => backingStore.read(),
    commit: async (snapshot: Parameters<MemoryRevocationStore["commit"]>[0]) => {
      if (holdNextCommit !== undefined) {
        announceCommitEntered?.();
        await new Promise<void>((resolveHold) => {
          holdNextCommit = resolveHold;
        });
        holdNextCommit = undefined;
      }
      await backingStore.commit(snapshot);
    },
  };
  const uplink = await startUplink(register, {
    bindHost: "127.0.0.1",
    port: 0,
    verifier: registry,
    helloTimeoutMs: 5_000,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  const consumer = new FeedConsumer([localSource()], { heartbeatSilenceMs: 30_000 });
  register(() => {
    consumer.close();
  });
  const published: AgentFeedMessage[] = [];
  consumer.subscribe((message) => published.push(message));
  const effects: FleetReloadEffects = {
    removeMachine: (nodeId) => {
      consumer.removeMachine(nodeId);
    },
    closeRevokedLegs: (admittedGenerations) => {
      uplink.closeRevokedLegs(admittedGenerations);
    },
    addMachine: (nodeId) => {
      consumer.addMachine(uplink.feedSourceFor(nodeId));
    },
  };
  const reloader = new MachineRegistryReloader({
    registry,
    store,
    effects,
    readCredential: readMachineRegistryCredential,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  const reload = async (machineRows: readonly MachineRegistryRow[]): Promise<void> => {
    const outcome = await reloader.reload(machineRows);
    assert.equal(outcome.kind, "applied", `the reload was refused: ${JSON.stringify(outcome)}`);
  };
  const reloadHoldingCommit = async (
    machineRows: readonly MachineRegistryRow[],
  ): Promise<HeldReload> => {
    const commitEntered = new Promise<void>((resolveEntered) => {
      announceCommitEntered = resolveEntered;
    });
    holdNextCommit = () => undefined;
    const settled = reloader.reload(machineRows).then((outcome) => {
      assert.equal(outcome.kind, "applied", `the held reload was refused: ${JSON.stringify(outcome)}`);
    });
    await commitEntered;
    return { release: () => holdNextCommit?.(), settled };
  };
  return {
    uplink,
    consumer,
    reload,
    reloadHoldingCommit,
    published,
    rows,
    register,
    diagnostics,
  };
}

async function withFleet(run: (world: FleetWorld) => Promise<void>): Promise<void> {
  await withBoundedUplinkFixture(buildFleet, run, "machine registry revocation fixture");
}

/**
 * One machine's control leg as its connector opens it: a dial, its hello, and the feed-available
 * that makes the leg this machine's feed rather than a session.
 */
async function openControlLeg(
  world: FleetWorld,
  secret: string,
  nodeId: string,
): Promise<Readonly<{ socket: WebSocket; closes: ObservedClose[] }>> {
  const socket = await openUplinkSocket(
    world.register,
    world.uplink.address().port,
    machineSubprotocols(secret),
  );
  const closes: ObservedClose[] = [];
  socket.on("close", (code, reason) => {
    closes.push({ code, reason: reason.toString() });
  });
  socket.send(
    serializeFrame({
      type: "connector.hello",
      protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      forkCommit: "8504e5cf",
      daemonProtocolVersion: 20,
    }),
  );
  socket.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
  await waitFor(
    () => statusOf(world, nodeId) === "feed-available",
    `machine ${nodeId} to read as available`,
  );
  return { socket, closes };
}

function statusOf(world: FleetWorld, nodeId: string): string | undefined {
  const status = world.consumer
    .getFeedStatuses()
    .find((feedStatus) => feedStatus.nodeId === nodeId);
  return status?.message.status;
}

void test("removing a machine terminates its legs as revoked and leaves the other machine alone", async () => {
  await withFleet(async (world) => {
    await world.reload([world.rows.a, world.rows.b]);
    const machineA = await openControlLeg(world, A_SECRET, "node-a");
    const machineB = await openControlLeg(world, B_SECRET, "node-b");
    world.published.length = 0;

    await world.reload([world.rows.a]);
    await waitFor(() => machineB.closes.length === 1, "machine B's leg to close");

    assert.deepEqual(machineB.closes, [
      { code: CONNECTOR_CLOSE_REVOKED_CODE, reason: CONNECTOR_CLOSE_REVOKED_REASON },
    ]);
    assert.deepEqual(
      world.published.filter((message) => message.nodeId === "node-b").map((message) => message.message),
      [
        {
          type: "agent.feed.status",
          status: "feed-unavailable",
          reason: "the machine was removed from the fleet registry",
          unavailable: "revoked",
        },
      ],
      "the removed machine's absence is stated once, with the registry as the reason",
    );
    assert.equal(statusOf(world, "node-b"), undefined, "and it is gone from the roster");
    assert.equal(statusOf(world, "node-a"), "feed-available", "machine A's feed is untouched");
    assert.deepEqual(
      world.published.filter((message) => message.nodeId === "node-a"),
      [],
      "and nothing was published about machine A at all",
    );
    assert.equal(machineA.closes.length, 0, "machine A's leg is still open");

    const refusal = await upgradeRefusal(
      world.uplink.address().port,
      machineSubprotocols(B_SECRET),
    );
    assert.equal(refusal.statusCode, 403);
    assert.equal(refusal.headers[FLEET_REFUSAL_HEADER], FLEET_REFUSAL_REVOKED);
  });
});

void test("rotating a machine's secret closes the legs of the old credential only", async () => {
  await withFleet(async (world) => {
    await world.reload([world.rows.a, world.rows.b]);
    const machineA = await openControlLeg(world, A_SECRET, "node-a");
    const machineB = await openControlLeg(world, B_SECRET, "node-b");

    await world.reload([world.rows.a, world.rows.b2]);
    await waitFor(() => machineB.closes.length === 1, "machine B's old-credential leg to close");

    assert.deepEqual(machineB.closes, [
      { code: CONNECTOR_CLOSE_REVOKED_CODE, reason: CONNECTOR_CLOSE_REVOKED_REASON },
    ]);
    assert.equal(machineA.closes.length, 0, "the machine that did not rotate keeps its leg");
    assert.notEqual(
      statusOf(world, "node-b"),
      undefined,
      "a rotation keeps the machine in the roster: it was never removed",
    );
    assert.equal(
      await dialOutcome(world.uplink.address().port, machineSubprotocols(B_SECOND_SECRET)),
      "opened",
      "and the new credential is admitted",
    );
  });
});

/**
 * Panel R1 finding F6: a dial that lands while the commit is in flight is admitted by the snapshot
 * still committed, so the leg it opens carries the old generation and the apply phase has to close
 * it. Recording the sweep's arguments proved the call, not the close.
 */
void test("a leg admitted during the commit is closed 4403 once the commit lands", async () => {
  await withFleet(async (world) => {
    await world.reload([world.rows.a, world.rows.b]);

    const held = await world.reloadHoldingCommit([world.rows.a]);
    // Admitted here because the committed snapshot is still the one that holds B, which is exactly
    // the window the amended ordering allows.
    const lateLeg = await openControlLeg(world, B_SECRET, "node-b");
    assert.equal(lateLeg.closes.length, 0, "the dial was admitted while the commit was in flight");
    held.release();
    await held.settled;

    await waitFor(() => lateLeg.closes.length === 1, "the late leg to be closed by the apply phase");
    assert.deepEqual(lateLeg.closes, [
      { code: CONNECTOR_CLOSE_REVOKED_CODE, reason: CONNECTOR_CLOSE_REVOKED_REASON },
    ]);
    const refusal = await upgradeRefusal(
      world.uplink.address().port,
      machineSubprotocols(B_SECRET),
    );
    assert.equal(refusal.headers[FLEET_REFUSAL_HEADER], FLEET_REFUSAL_REVOKED);
    assert.equal(statusOf(world, "node-b"), undefined, "and the machine is gone from the roster");
  });
});
