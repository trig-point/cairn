import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { CONNECTOR_PROTOCOL_VERSION, serializeFrame, type FeedEventListener } from "@cairn/contract/fleet";
import { readAgentIdentities, rewriteIdentityHints, type LaunchProcessUpdate } from "../src/agent-identities.ts";
import { createAgentIdentities, IdentityHintWriter } from "../src/agent-identity-runtime.ts";
import { AgentProcessReader } from "../src/agent-process-reader.ts";
import { fakeSockets } from "./support/fake-socket.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { waitUntil } from "./support/settle.mts";
import { shutdownFixture } from "./support/shutdown-fixture.mts";
import { agentList, agentSnapshot, bypassRecord, bypassStore, BYPASS_LAUNCH_PROCESS, BYPASS_SESSION, paneProcessInfo } from "./support/agent-process-fixture.mts";

const STARTED = Date.UTC(2026, 9, 7, 6, 30, 1);

async function until(condition: () => boolean, what: string): Promise<void> {
  assert.equal(await waitUntil(condition, CONNECTOR_TEST_HANG_CEILING_MS), true, `waited for ${what}`);
}

void test("a launch process waiting behind a held write survives a later batch without it", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-writer-queue-"));
  context.after(async () => await rm(directory, { recursive: true, force: true }));
  const path = join(directory, "agent-identities.json");
  const { cairnAgentId, ...launch } = bypassRecord({ launchId: "launch-1" });
  await writeFile(path, JSON.stringify({ version: 1, records: { [cairnAgentId]: launch } }));
  const held = Promise.withResolvers<void>();
  const writer = new IdentityHintWriter(async (updates) => {
    await held.promise;
    await rewriteIdentityHints(path, updates);
  }, assert.fail);
  const hint = (lastBoundPaneId: string) => ({ cairnAgentId, lastBoundTerminalId: "term-1", lastBoundPaneId });
  writer.write([hint("w1:p1")]);
  writer.write([{ cairnAgentId, launchId: "launch-1", launchProcess: BYPASS_LAUNCH_PROCESS, launchTerminalId: launch.launchTerminalId!, tuple: launch.tuple }]);
  writer.write([hint("w1:p2")]);
  held.resolve();
  await writer.idle();
  const read = await readAgentIdentities(path);
  assert.ok(read.kind === "ok");
  assert.deepEqual([read.records[0]?.launchProcess, read.records[0]?.lastBoundPaneId], [BYPASS_LAUNCH_PROCESS, "w1:p2"]);
});

void test("a failed start-time read is retried on the next list", async () => {
  let startReads = 0;
  let startReadsFinished = 0;
  const reader = new AgentProcessReader({
    readProcessInfo: () => Promise.resolve(paneProcessInfo(4242)),
    readStartedAtMs: (pid) => {
      startReads += 1;
      const startedAtMs = startReads === 1 || pid !== 4242 ? undefined : STARTED;
      startReadsFinished += 1;
      return Promise.resolve(startedAtMs);
    },
  });
  const store = bypassStore([bypassRecord({ cairnAgentId: "term-1", launchTerminalId: "term-1" })]);
  const list = () => reader.observe(agentList(agentSnapshot("term-1", "term-1", "session")), store, "default");
  list();
  await until(() => startReadsFinished === 1, "failed start-time read to finish");
  await setImmediate();
  assert.equal(reader.readingFor("term-1"), undefined);
  list();
  await until(() => reader.readingFor("term-1") !== undefined, "retried start-time reading");
  assert.equal(startReads, 2);
});

void test("a resubscribed feed uses only process readings from the new subscription", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-process-reconnect-"));
  const identitiesPath = join(directory, "agent-identities.json");
  const terminalId = "term-1";
  const paneId = "w1:p1";
  const { cairnAgentId, ...launch } = bypassRecord({ launchId: "old-launch" });
  const writeLaunch = (record: typeof launch) => writeFile(identitiesPath,
    JSON.stringify({ version: 1, records: { [cairnAgentId]: record } }));
  const lateOldProcess = Promise.withResolvers<ReturnType<typeof paneProcessInfo>>();
  const freshProcess = Promise.withResolvers<ReturnType<typeof paneProcessInfo>>();
  const freshIdentity = { pid: 5151, startedAtMs: STARTED + 1 };
  const processReads = [Promise.resolve(paneProcessInfo(BYPASS_LAUNCH_PROCESS.pid)), lateOldProcess.promise];
  const reader = new AgentProcessReader({
    readProcessInfo: () => processReads.shift() ?? freshProcess.promise,
    readStartedAtMs: (pid) => Promise.resolve(pid === freshIdentity.pid ? freshIdentity.startedAtMs : STARTED),
  });
  const timer = new ManualTimer();
  const identities = createAgentIdentities({
    path: identitiesPath,
    herdrSession: "default",
    startCodexThreadServer: () => assert.fail("unexpected Codex process"),
    startMuseSessionServer: () => assert.fail("unexpected Muse process"),
    timer,
    processReader: reader,
    onDiagnostic: assert.fail,
  });
  const launchUpdates: LaunchProcessUpdate[] = [];
  const writer = new IdentityHintWriter((updates) => {
    launchUpdates.push(...updates.filter((update) => "launchProcess" in update));
    return Promise.resolve();
  }, assert.fail);
  const sockets = fakeSockets();
  let feedListener: FeedEventListener | undefined;
  const connector = shutdownFixture({
    daemon: { clientSocketPath: join(directory, "unused.sock"), protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1000, maxFrameBytes: 4194304 },
    socketFactory: sockets.factory,
    reconnectDelayTimer: timer,
    feedSource: { nodeId: "gateway", subscribe: (listener) => {
      feedListener = listener;
      return () => { feedListener = undefined; };
    } },
    agentIdentities: {
      ...identities,
      hintWriter: writer,
      processes: { reader, rotations: new IdentityHintWriter(() => Promise.resolve(), assert.fail) },
    },
  });
  const admit = () => {
    const socket = sockets.latest();
    socket.open();
    socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "gateway", fence: 0 }));
  };
  const list = () => {
    assert.ok(feedListener, "the feed subscribed");
    feedListener(agentList(agentSnapshot(terminalId, paneId, BYPASS_SESSION)));
  };

  try {
    await writeLaunch({ ...launch, launchProcess: BYPASS_LAUNCH_PROCESS });
    connector.start();
    admit();
    list();
    await until(() => reader.readingFor(terminalId)?.process.pid === BYPASS_LAUNCH_PROCESS.pid, "old process to be cached");
    list();
    assert.equal(processReads.length, 0, "the old subscription has another read in flight");
    sockets.control().remoteClose("control link dropped");
    assert.equal(feedListener, undefined, "the old feed unsubscribed");

    await writeLaunch({ ...launch, launchId: "registered-launch" });
    timer.runNext();
    admit();
    list();
    await writer.idle();
    assert.deepEqual({ reading: reader.readingFor(terminalId), launchUpdates },
      { reading: undefined, launchUpdates: [] }, "the first list cannot refill the cleared launch from the old cache");

    lateOldProcess.resolve(paneProcessInfo(BYPASS_LAUNCH_PROCESS.pid));
    await setImmediate();
    assert.equal(reader.readingFor(terminalId), undefined, "a read from the old subscription cannot repopulate the cache");
    freshProcess.resolve(paneProcessInfo(freshIdentity.pid));
    await until(() => reader.readingFor(terminalId)?.process.pid === freshIdentity.pid, "fresh process to be cached");
    list();
    await writer.idle();
    assert.deepEqual(launchUpdates, [{ cairnAgentId, launchId: "registered-launch", launchProcess: freshIdentity, launchTerminalId: terminalId, tuple: launch.tuple }]);
  } finally {
    await connector.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
