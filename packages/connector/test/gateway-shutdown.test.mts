import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConnectorFrame, type ConnectorActionReplyFrame } from "@cairn/contract/fleet";
import { HerdrDaemonClient } from "@cairn/herdr-client";
import { durableReplaceFile } from "@cairn/host-service";
import { ActionExecutor } from "../src/actions/executor.ts";
import { acquireNodeLock, NodeLockUnavailableError } from "../src/actions/node-lock.ts";
import { BalancerKeyAdmin } from "../src/model-gateway/balancer-keys.ts";
import { GatewayKeyRecords } from "../src/model-gateway/key-records.ts";
import { machineGatewayKeys, keyFingerprint } from "../src/model-gateway/key-actions.ts";
import { ShutdownBudget } from "../src/shutdown.ts";
import { FakeBalancers, SteppedClock, settleWith } from "./support/gateway-balancers.mts";
import { deferred, nextShutdownMessage, privateShutdownRoot, shutdownFixture, waitForShutdownPhase } from "./support/shutdown-fixture.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { fixtureWindowsPrivacy, privateFixtureTest as test } from "./support/native-private-fixture.mts";

const options = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };
const names = { claude: "gw-teamclaude", codex: "gw-codex-lb" };

void test("a successor cannot overwrite retained keys while the old reconcile drains", options, async (context) => {
  const { root, onCleanup } = await privateShutdownRoot(context, "cairn-key-shutdown-");
  const path = join(root, "records", "keys.json");
  const records = new GatewayKeyRecords({ path, windowsPrivacy: fixtureWindowsPrivacy });
  const key = randomBytes(24).toString("hex");
  await mkdir(join(root, "records"), { mode: 0o700 });
  await writeFile(path, JSON.stringify({ version: 1, keys: [{ nodeId: "departed", key, fingerprint: keyFingerprint(key) }] }), { mode: 0o600 });
  const entered = deferred();
  const resume = deferred();
  const balancers = new FakeBalancers(names);
  const admin = new BalancerKeyAdmin({ docker: balancers.docker, probes: balancers.probes, containers: names,
    ports: { claude: 3456, codex: 2455 }, clock: new SteppedClock(), keyRecords: { path, windowsPrivacy: fixtureWindowsPrivacy },
    rejectionProbes: { claude: () => Promise.resolve("rejected" as const), codex: async () => { entered.resolve(); await resume.promise; return "rejected"; } } });
  const keys = machineGatewayKeys({ nodeId: "gateway", clientKeyPath: join(root, "client.key"), admin });
  const nodeLock = await acquireNodeLock({ stateRoot: root, nodeId: "gateway", onCompromised: () => undefined });
  // The child-process handshake must not consume the connector's shutdown budget.
  const connector = shutdownFixture({ nodeLock, gatewayKeys: keys, shutdown: new ShutdownBudget(new SteppedClock()) });
  const running = keys.reconcile(["gateway"], 41);
  onCleanup(async () => { resume.resolve(); await running; await connector.stop(); });
  await waitForShutdownPhase(entered.promise, running, "gateway reconcile");
  const child = spawn(process.execPath, [fileURLToPath(new URL("./gateway-shutdown-probe.mts", import.meta.url)), root], { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true });
  const closed = once(child, "close");
  onCleanup(async () => { child.kill("SIGKILL"); await closed; });
  assert.equal(await nextShutdownMessage(child), "ready");
  const stopping = connector.stop();
  const refused = nextShutdownMessage(child);
  child.send("attempt");
  assert.equal(await refused, "locked", "stop must retain the SQLite lock while reconcile is paused");
  resume.resolve();
  assert.equal((await running).kind, "ok");
  await stopping;
  const issued = nextShutdownMessage(child);
  child.send("attempt");
  assert.equal(await issued, "ok");
  assert.ok((await records.read()).some((record) => record.nodeId === "beta" && "key" in record));
});

void test("queued and post-stop work refuses before record reads, key generation or Docker", options, async (context) => {
  const { root, onCleanup } = await privateShutdownRoot(context, "cairn-refuse-keys-");
  const path = join(root, "records", "keys.json");
  const entered = deferred();
  const resume = deferred();
  const balancers = new FakeBalancers(names);
  let generated = 0;
  let writes = 0;
  let beforeQueue: { generated: number; docker: number; writes: number } | undefined;
  const clock = new SteppedClock();
  const admin = new BalancerKeyAdmin({ clock, containers: names, ports: { claude: 3456, codex: 2455 },
    docker: async (...args) => { entered.resolve(); await resume.promise; return await balancers.docker(...args); },
    probes: { ...balancers.probes, codex: async (...args) => {
      const accepted = await balancers.probes.codex(...args);
      beforeQueue ??= { generated, docker: balancers.calls.length, writes };
      return accepted;
    } },
    keyRecords: { path, windowsPrivacy: fixtureWindowsPrivacy, replace: async (...args) => {
      await durableReplaceFile(...args);
      writes++;
    } }, generateKey: () => { generated++; return "fixture-issued-shutdown-key-0001"; } });
  const keys = machineGatewayKeys({ nodeId: "gateway", clientKeyPath: join(root, "client.key"), admin });
  const running = keys.issue("alpha");
  onCleanup(async () => { resume.resolve(); await running; await keys.stop(); });
  await waitForShutdownPhase(entered.promise, running, "gateway issuance");
  const queued = [keys.issue("beta"), keys.reconcile(["gateway"], 41)];
  const drain = keys.stop();
  for (const result of await Promise.all([...queued, keys.issue("gamma"), keys.reconcile([], 42)])) assert.equal(result.kind, "refused");
  assert.equal(generated, 0);
  assert.equal(balancers.calls.length, 0);
  await assert.rejects(access(join(root, "records")), { code: "ENOENT" });
  resume.resolve();
  assert.equal((await running).kind, "ok");
  await drain;
  await settleWith(clock, admin.whenIdle());
  assert.equal(generated, 1);
  assert.ok(beforeQueue);
  assert.deepEqual({ generated, docker: balancers.calls.length, writes }, beforeQueue);
  const client = machineGatewayKeys({ nodeId: "client", clientKeyPath: join(root, "absent") });
  await client.stop();
});

void test("gateway issuance reports both key record publication failures", options, async context => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) {
    const { root, onCleanup } = await privateShutdownRoot(context, "cairn-key-publication-");
    const path = join(root, "records", "keys.json");
    const balancers = new FakeBalancers(names);
    const admin = new BalancerKeyAdmin({ docker: balancers.docker, probes: balancers.probes, containers: names,
      clock: new SteppedClock(), ports: { claude: 3456, codex: 2455 }, keyRecords: { path, windowsPrivacy: fixtureWindowsPrivacy,
        replace: async (source, target) => {
          if (outcome === "confirmed-refused") return durableReplaceFile(join(root, "missing.tmp"), target);
          await durableReplaceFile(source, target);
          throw new Error("Fixture lost the reply after moving");
        } } });
    const keys = machineGatewayKeys({ nodeId: "gateway", clientKeyPath: join(root, "client.key"), admin });
    const reply = Promise.withResolvers<ConnectorActionReplyFrame>();
    const link = { send: (text: string) => {
      const frame = parseConnectorFrame(text);
      if (frame.type === "connector.action.reply") reply.resolve(frame);
    } };
    const executor = new ActionExecutor({ nodeId: "gateway", gatewayKeys: keys,
      client: new HerdrDaemonClient({ nodeId: "gateway", stateFeedUrl: "unix:///unused", callDeadlineMs: 1_000,
        maxReplyFrameBytes: 4_096, socketFactory: () => { throw new Error("Key actions do not use the daemon"); } }),
      maxBudgetMilliseconds: 60_000, maxOutstandingActions: 1, isCurrentLink: candidate => candidate === link });
    onCleanup(async () => { executor.stop(); await keys.stop(); });
    executor.receive({ type: "connector.action.request", action: "gateway.key.issue", requestId: "publication",
      nodeId: "gateway", budgetMs: 50_000, fence: 0, daemonGeneration: 0, payload: { nodeId: "alpha" } }, link);
    const result = await reply.promise;
    if (outcome === "confirmed-refused") {
      assert.equal(result.outcome, "refused");
      assert.deepEqual(result.reason, { code: "gateway-key-unwritable" });
    } else assert.equal(result.outcome, "unknown");
    assert.equal(balancers.calls.some(call => JSON.stringify(call).includes('"op":"add"')), false);
    if (outcome === "confirmed-refused") await assert.rejects(access(path), { code: "ENOENT" });
    else assert.equal((await new GatewayKeyRecords({ path, windowsPrivacy: fixtureWindowsPrivacy }).read())[0]?.nodeId, "alpha");
  }
});

for (const boundary of ["before rename", "after rename"] as const) {
  void test(`the lock survives ${boundary} until replacement readback settles`, options, async (context) => {
    const { root, onCleanup } = await privateShutdownRoot(context, "cairn-key-replace-");
    const path = join(root, "records", "keys.json");
    const entered = deferred();
    const resume = deferred();
    const balancers = new FakeBalancers(names);
    const records = new GatewayKeyRecords({ path, windowsPrivacy: fixtureWindowsPrivacy });
    const read = records.read.bind(records);
    let renamed = false;
    context.mock.method(GatewayKeyRecords.prototype, "read", async () => {
      const records = await read();
      if (renamed && boundary === "after rename") { entered.resolve(); await resume.promise; }
      return records;
    });
    const admin = new BalancerKeyAdmin({ docker: balancers.docker, probes: balancers.probes, containers: names,
      clock: new SteppedClock(), ports: { claude: 3456, codex: 2455 }, keyRecords: { path, windowsPrivacy: fixtureWindowsPrivacy, replace: async (source, target) => {
        if (boundary === "before rename") { entered.resolve(); await resume.promise; }
        await durableReplaceFile(source, target);
        renamed = true;
      } } });
    const keys = machineGatewayKeys({ nodeId: "gateway", clientKeyPath: join(root, "client.key"), admin });
    const lock = await acquireNodeLock({ stateRoot: root, nodeId: "gateway", onCompromised: () => undefined });
    const connector = shutdownFixture({ gatewayKeys: keys, nodeLock: lock });
    const issuing = keys.issue("alpha");
    onCleanup(async () => { resume.resolve(); await issuing; await connector.stop(); });
    await waitForShutdownPhase(entered.promise, issuing, "gateway replacement");
    const stopping = connector.stop();
    await assert.rejects(acquireNodeLock({ stateRoot: root, nodeId: "gateway", onCompromised: () => undefined }), NodeLockUnavailableError);
    resume.resolve();
    assert.equal((await issuing).kind, "ok");
    await stopping;
    assert.ok((await new GatewayKeyRecords({ path, windowsPrivacy: fixtureWindowsPrivacy }).read()).some((record) => record.nodeId === "alpha" && "key" in record));
  });
}
