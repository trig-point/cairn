import assert from "node:assert/strict";
import { chmod, mkdir, rmdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveHostRecordPaths, type HostRecordEntry } from "@cairn/contract/host-record";
import { createModelGateway, gatewayOptions } from "../src/bin.ts";
import { prepareMemberClaudeProfile } from "../src/claude-profile-launch.ts";
import { GatewayClientPorts } from "../src/model-gateway/client-ports.ts";
import { ModelGateway, launchArgsWith } from "../src/model-gateway/index.ts";
import { openReviewCodexRoute } from "../src/model-gateway/launch-route.ts";
import { GatewayRecordGate, heldUsageReaders } from "../src/model-gateway/record-gate.ts";
import { ClaudeSettingsFiles } from "../src/model-gateway/claude-settings-files.ts";
import { LaunchRouteTable } from "../src/launch-routes.ts";
import { answering } from "./support/answering-balancer.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { echo, exchangeThrough, FLEET_SECRET, GATEWAY_NODE, GATEWAY_SECRET, startBalancer, startRelay, until } from "./support/relay-harness.mts";

// The fixtures write owner-only files by mode, which is not how Windows says it.
const options = { timeout: CONNECTOR_TEST_HANG_CEILING_MS, skip: process.platform === "win32" };
const AT = "2027-01-15T18:30:00.000Z";
const entry = (number: number, machine: string, previousMachine: string, outcome: HostRecordEntry["outcome"]): HostRecordEntry =>
  ({ role: "gateways", number, machine, previousMachine, at: AT, by: "operator", how: "button", outcome });

async function gatewayMachine(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-record-gate-")));
  const environment = { HOME: root };
  const { recordPath } = resolveHostRecordPaths(environment);
  await mkdir(join(root, ".local", "state", "cairn"), { recursive: true, mode: 0o700 });
  const clientKeyPath = join(root, "client-key");
  await writeFile(clientKeyPath, "made-up-client-key-0123456789\n", { mode: 0o600 });
  let reached = 0;
  const balancer = await startBalancer(answering((socket) => { reached += 1; echo(socket); }));
  const relay = await startRelay(2);
  const config = { mode: "gateway" as const, relayUrl: relay.relayUrl, clientKeyPath, codex: { port: balancer.port } };
  const lines: string[] = [];
  // node:test runs `after` steps in the order added and stops at the first that throws, so one step stops everything.
  const stops: (() => unknown)[] = [];
  const member = new GatewayClientPorts({ relayUrl: relay.relayUrl, secret: FLEET_SECRET, ports: { codex: 0 }, clock: relay.clock });
  const { codex: memberPort } = await member.start();
  context.after(async () => {
    const failures: unknown[] = [];
    for (const stop of [...stops, () => member.stop(), () => relay.close(), () => balancer.close(),
      () => rm(root, { recursive: true, force: true })]) {
      try { await stop(); } catch (error) { failures.push(error); }
    }
    if (failures.length > 0) throw new AggregateError(failures, "the gateway machine did not stop cleanly");
  });
  return {
    environment, config, lines, relay, memberPort: memberPort!,
    /** Stopped before the machine's folder is removed. */
    stops: (stop: () => unknown) => { stops.push(stop); },
    reached: () => reached,
    record: async (...entries: HostRecordEntry[]) => {
      await writeFile(recordPath, JSON.stringify({ version: 1, entries }));
      await chmod(recordPath, 0o600);
    },
    damage: async () => { await writeFile(recordPath, "{"); },
    recordText: () => readFile(recordPath, "utf8"),
    stopFile: resolveHostRecordPaths(environment).gatewayFaultPath,
    codexPortFile: join(root, "connector", "codex-ingress-port"),
    /** One connector start: a new gate and gateway over the same files. */
    start: async (watchFolder?: ConstructorParameters<typeof GatewayRecordGate>[0]["watchFolder"]) => {
      const onDiagnostic = (line: string) => { lines.push(line); };
      const gate = new GatewayRecordGate({ environment, nodeId: GATEWAY_NODE, onDiagnostic, clock: relay.clock, ...(watchFolder === undefined ? {} : { watchFolder }) });
      const gateway = new ModelGateway({ config, secret: GATEWAY_SECRET, nodeId: GATEWAY_NODE, stateRoot: join(root, "connector"),
        claudeHome: root, installRecordPath: join(root, "no-install-record.json"), recordGate: gate, clock: relay.clock, onDiagnostic });
      stops.push(() => gateway.stop());
      await gateway.startRecorded();
      return { gate, gateway };
    },
    pooled: () => until(() => relay.relay.counts().idlePool === 2, context.signal),
    closed: () => until(() => relay.relay.counts().idlePool === 0, context.signal),
  };
}

const passes = async (port: number): Promise<boolean> => (await exchangeThrough(port, Buffer.from("ping"))).received.toString() === "ping";

void test("a gateway machine with no entry and no number from the host serves as before", options, async (context) => {
  const machine = await gatewayMachine(context);
  const { gate, gateway } = await machine.start();
  await machine.pooled();
  await gate.heard("some-other-machine", undefined);
  assert.equal(gateway.held(), undefined);
  assert.equal(await passes(machine.memberPort), true);
  assert.deepEqual(machine.lines, []);
});

void test("an old record and a host that announces another machine stop serving, also after a restart with the host off", options, async (context) => {
  const machine = await gatewayMachine(context);
  await machine.record(entry(1, GATEWAY_NODE, "first-machine", "done"));
  const before = await machine.recordText();
  const first = await machine.start();
  await machine.pooled();
  await first.gate.heard("new-machine", 2);
  await machine.closed();
  assert.equal(first.gateway.held(), "new-machine runs the gateways.");
  await first.gateway.stop();
  const second = await machine.start();
  assert.equal(second.gateway.held(), "new-machine runs the gateways.");
  assert.equal(await passes(machine.memberPort), false);
  assert.equal(machine.reached(), 0);
  assert.equal(await machine.recordText(), before, "the connector never writes the record");
});

void test("a lower number from the host closes nothing and is logged once", options, async (context) => {
  const machine = await gatewayMachine(context);
  await machine.record(entry(3, GATEWAY_NODE, "old-machine", "started"));
  const { gate, gateway } = await machine.start();
  await gate.heard("old-machine", 2);
  await gate.heard("old-machine", 2);
  assert.equal(gateway.held(), undefined);
  assert.deepEqual(machine.lines, ["model gateway: the host still announces old-machine (number 2)"]);
});

void test("an open move leaves the old machine serving, an answer in flight included, and a move that goes back serves again", options, async (context) => {
  const machine = await gatewayMachine(context);
  const { gate, gateway } = await machine.start();
  await machine.pooled();
  const answer = connect({ host: "127.0.0.1", port: machine.memberPort, allowHalfOpen: true });
  machine.stops(() => answer.destroy());
  let received = "";
  answer.on("data", (bytes: Buffer) => { received += bytes.toString(); });
  answer.write("first ");
  await until(() => received === "first ", context.signal);
  await machine.record(entry(2, "new-machine", GATEWAY_NODE, "open"));
  await gate.refresh();
  answer.end("second");
  await once(answer, "end");
  assert.equal(received, "first second");
  await machine.record(entry(2, "new-machine", GATEWAY_NODE, "done"));
  await gate.refresh();
  await machine.closed();
  assert.equal(gateway.held(), "new-machine runs the gateways.");
  await machine.record(entry(2, "new-machine", GATEWAY_NODE, "done"), entry(3, GATEWAY_NODE, "new-machine", "open"));
  await gate.refresh();
  assert.equal(gateway.held(), "Gateways are moving.");
  await machine.record(entry(2, "new-machine", GATEWAY_NODE, "done"), entry(3, GATEWAY_NODE, "new-machine", "went-back"));
  await gate.refresh();
  assert.equal(gateway.held(), "new-machine runs the gateways.");
  await machine.record(entry(2, "new-machine", GATEWAY_NODE, "went-back"));
  await gate.refresh();
  await machine.pooled();
  assert.equal(gateway.held(), undefined);
  assert.equal(await passes(machine.memberPort), true);
});

void test("the new machine of an open move opens the relay and passes nothing on", options, async (context) => {
  const machine = await gatewayMachine(context);
  await machine.record(entry(2, GATEWAY_NODE, "old-machine", "open"));
  const { gateway } = await machine.start();
  await machine.pooled();
  assert.equal(await passes(machine.memberPort), false);
  assert.equal(machine.reached(), 0);
  assert.equal(gateway.held(), "Gateways are moving.");
});

void test("a closed machine refuses an agent's launch and a review seat with who runs the gateways", options, async (context) => {
  const machine = await gatewayMachine(context);
  await machine.record(entry(2, "new-machine", GATEWAY_NODE, "done"));
  const { gateway } = await machine.start();
  const launched = await launchArgsWith(null, new LaunchRouteTable({}), gateway, "codex", "w1:p1", 100,
    new ClaudeSettingsFiles({ routeDirectory: join(machine.environment.HOME, "settings") }));
  assert.deepEqual(launched, { accepted: false, code: "gateway-unreachable", gatewayFailure: "configuration", reason: "new-machine runs the gateways." });
  await assert.rejects(gateway.route.openCodexIngress(), { message: "new-machine runs the gateways." });
  await mkdir(join(machine.environment.HOME, ".config", "cairn"), { recursive: true });
  await writeFile(join(machine.environment.HOME, ".config", "cairn", "config.json"), JSON.stringify({ daemon: { nodeId: GATEWAY_NODE } }));
  assert.deepEqual(await openReviewCodexRoute({ modelGateway: machine.config, paths: { stateRoot: join(machine.environment.HOME, "connector") } },
    { environment: machine.environment }), { refusal: "new-machine runs the gateways." });
  // A stop the connector couldn't write is known only to its live gate.
  assert.deepEqual(await openReviewCodexRoute({ modelGateway: machine.config, paths: { stateRoot: join(machine.environment.HOME, "connector") } },
    { environment: {}, held: () => "other-machine runs the gateways." }), { refusal: "other-machine runs the gateways." });
  const connector = { paths: { stateRoot: join(machine.environment.HOME, "connector") }, transcript: {},
    modelGateway: { ...machine.config, claude: { port: 1, caCertPath: join(machine.environment.HOME, "ca.pem") } } };
  await assert.rejects(prepareMemberClaudeProfile(connector as unknown as Parameters<typeof prepareMemberClaudeProfile>[0],
    { secret: GATEWAY_SECRET, nodeId: GATEWAY_NODE }, { environment: machine.environment, permissionMode: "default", signal: new AbortController().signal } as unknown as Parameters<typeof prepareMemberClaudeProfile>[2]),
  { message: "new-machine runs the gateways." });
});

void test("a closed machine refuses a Muse start with who runs the gateways", options, async (context) => {
  const machine = await gatewayMachine(context);
  await machine.record(entry(2, "new-machine", GATEWAY_NODE, "done"));
  const { gateway } = await machine.start();
  assert.deepEqual(await launchArgsWith(null, new LaunchRouteTable({}), gateway, "muse", "w1:p1", 100,
    new ClaudeSettingsFiles({ routeDirectory: join(machine.environment.HOME, "settings") })),
  { accepted: false, code: "gateway-unreachable", gatewayFailure: "configuration", reason: "new-machine runs the gateways." });
});

void test("a closed machine's Muse check says who runs the gateways and asks no balancer", options, async (context) => {
  const machine = await gatewayMachine(context);
  await machine.record(entry(2, "new-machine", GATEWAY_NODE, "done"));
  const { gateway } = await machine.start();
  assert.deepEqual(await gateway.probe("muse", 100), { reachable: false, hop: "balancer", detail: "new-machine runs the gateways." });
});

void test("an unread record opens nothing at a start and is tried again, and closes nothing that runs", options, async (context) => {
  const machine = await gatewayMachine(context);
  await machine.damage();
  // No file event arrives, so only the retry can read the repaired record.
  const { gate, gateway } = await machine.start(() => { throw new Error("no watcher here"); });
  assert.match(gateway.held() ?? "", /^Can't read .*host-record\.json\.$/u);
  assert.equal(machine.relay.relay.counts().idlePool, 0);
  await machine.record(entry(1, GATEWAY_NODE, "old-machine", "done"));
  machine.relay.clock.advance(5_000);
  await until(() => gateway.held() === undefined, context.signal);
  await machine.pooled();
  await machine.damage();
  await gate.refresh();
  assert.equal(gateway.held(), undefined);
  assert.equal(await passes(machine.memberPort), true);
  assert.equal(machine.lines.filter((line) => line.startsWith("model gateway: stays closed")).length, 1);
  assert.equal(machine.lines.filter((line) => line.startsWith("model gateway: the host record is not watched (no watcher here)")).length, 1);
});

void test("a closed machine opens no usage source, and reads one again once it serves", options, async () => {
  let held = true;
  let opened = 0;
  const readers = heldUsageReaders({ claude: () => { opened += 1; return Promise.resolve(undefined); } }, () => held);
  const signal = new AbortController().signal;
  assert.equal(await readers.claude!({ port: 1 }, signal), undefined);
  assert.equal(opened, 0);
  held = false;
  await readers.claude!({ port: 1 }, signal);
  assert.equal(opened, 1);
});

for (const outcome of ["started", "open"] as const) {
  void test(`an old machine whose record stayed at "${outcome}" stops on the host's word, and serves again after a move back`, options, async (context) => {
    const machine = await gatewayMachine(context);
    const given = entry(2, "new-machine", GATEWAY_NODE, outcome);
    await machine.record(given);
    const first = await machine.start();
    await machine.pooled();
    await first.gate.heard("new-machine", 2);
    await machine.closed();
    await first.gateway.stop();
    const { gate, gateway } = await machine.start();
    assert.equal(gateway.held(), "new-machine runs the gateways.");
    // Recording the move back follows the host's record, where the earlier move is done.
    const settled = { ...given, outcome: "done" as const };
    await machine.record(settled, entry(3, GATEWAY_NODE, "new-machine", "open"));
    await gate.refresh();
    assert.equal(gateway.held(), "Gateways are moving.");
    await machine.record(settled, entry(3, GATEWAY_NODE, "new-machine", "done"));
    await gate.refresh();
    assert.equal(gateway.held(), undefined);
  });
}

void test("the host's word closes before it can be saved or compared, and is saved once it can be", options, async (context) => {
  const machine = await gatewayMachine(context);
  const { gate, gateway } = await machine.start();
  await machine.pooled();
  await machine.damage();
  await mkdir(machine.stopFile);
  await gate.heard("new-machine", 2);
  await machine.closed();
  assert.equal(gateway.held(), "new-machine runs the gateways.");
  await rmdir(machine.stopFile);
  await writeFile(machine.stopFile, "{", { mode: 0o600 });
  machine.relay.clock.advance(5_000);
  await gate.refresh();
  assert.partialDeepStrictEqual(JSON.parse(await readFile(machine.stopFile, "utf8")), { machine: "new-machine", number: 2 });
});

void test("a port that fails to open leaves nothing open and is tried again", options, async (context) => {
  const machine = await gatewayMachine(context);
  await machine.record(entry(1, "new-machine", GATEWAY_NODE, "done"));
  const { gate, gateway } = await machine.start();
  await mkdir(machine.codexPortFile, { recursive: true });
  await machine.record(entry(2, GATEWAY_NODE, "new-machine", "done"));
  await gate.refresh();
  await machine.closed();
  assert.equal(gateway.held(), "The gateway ports did not open.");
  await rmdir(machine.codexPortFile);
  machine.relay.clock.advance(5_000);
  await until(() => gateway.held() === undefined, context.signal);
  await machine.pooled();
  assert.equal(await passes(machine.memberPort), true);
});

void test("a change of the record is applied without a contact or a retry", options, async (context) => {
  const machine = await gatewayMachine(context);
  const { gateway } = await machine.start();
  await machine.record(entry(2, "new-machine", GATEWAY_NODE, "done"));
  await until(() => gateway.held() !== undefined, context.signal);
  assert.equal(gateway.held(), "new-machine runs the gateways.");
  await machine.closed();
});

void test("the connector gates a gateway machine and tells the stores it is closed", options, async (context) => {
  const machine = await gatewayMachine(context);
  await machine.record(entry(2, "new-machine", GATEWAY_NODE, "done"));
  const config = { connector: { paths: { stateRoot: join(machine.environment.HOME, "connector") }, transcript: {}, daemon: { protocolVersion: 20 }, modelGateway: machine.config } };
  const gateway = createModelGateway(config as unknown as Parameters<typeof createModelGateway>[0], GATEWAY_SECRET, GATEWAY_NODE,
    { environment: machine.environment, clock: machine.relay.clock })!;
  machine.stops(() => gateway.stop());
  await gateway.startRecorded();
  assert.equal(gatewayOptions(gateway, {}, machine.environment, () => undefined).gatewaysClosed?.(), true);
});

void test("a stop the record settled is deleted, so an unread record closes nothing, and an unsettled stop stays", options, async (context) => {
  const machine = await gatewayMachine(context);
  const { gate, gateway } = await machine.start();
  await machine.pooled();
  await gate.heard("new-machine", 3);
  await machine.closed();
  await machine.damage();
  await gate.refresh();
  assert.equal(gateway.held(), "new-machine runs the gateways.");
  await machine.record(entry(4, GATEWAY_NODE, "new-machine", "done"));
  await gate.refresh();
  await assert.rejects(readFile(machine.stopFile), { code: "ENOENT" });
  await machine.damage();
  await gate.refresh();
  assert.equal(gateway.held(), undefined);
  await machine.pooled();
  assert.equal(await passes(machine.memberPort), true);
});

void test("a failed opening is tried again also after the record could not be read", options, async (context) => {
  const machine = await gatewayMachine(context);
  await machine.record(entry(1, "new-machine", GATEWAY_NODE, "done"));
  const { gate, gateway } = await machine.start(() => { throw new Error("no watcher here"); });
  await mkdir(machine.codexPortFile, { recursive: true });
  const good = entry(2, GATEWAY_NODE, "new-machine", "done");
  await machine.record(good);
  await gate.refresh();
  await machine.damage();
  machine.relay.clock.advance(5_000);
  await gate.refresh();
  await rmdir(machine.codexPortFile);
  await machine.record(good);
  machine.relay.clock.advance(300_000);
  await until(() => gateway.held() === undefined, context.signal);
  await machine.pooled();
  assert.equal(gateway.held(), undefined);
});

void test("a closing that fails is applied again", options, async (context) => {
  const machine = await gatewayMachine(context);
  const applied: string[] = [];
  const gate = new GatewayRecordGate({ environment: machine.environment, nodeId: GATEWAY_NODE, clock: machine.relay.clock, onDiagnostic: () => undefined });
  machine.stops(() => gate.stop());
  await gate.start((access) => {
    applied.push(access.kind);
    return applied.length === 2 ? Promise.reject(new Error("a port stayed open")) : Promise.resolve();
  });
  await machine.record(entry(2, "new-machine", GATEWAY_NODE, "done"));
  await gate.refresh();
  await gate.refresh();
  assert.deepEqual(applied.slice(0, 3), ["serves", "closed", "closed"]);
});
