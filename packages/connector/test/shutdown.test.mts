import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { MessageChannel } from "node:worker_threads";
import { connect, Server } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { WINDOWS_GRACEFUL_STOP_SECONDS } from "@cairn/host-service";
import { shutdownConnector } from "../src/bin.ts";
import { createReviewGateway } from "../src/model-gateway/review-gateway.ts";
import { listenOwnerOnly } from "../src/local-socket.ts";
import { ShutdownBudget, SHUTDOWN_HARD_MS } from "../src/shutdown.ts";
import { GatewayKeyRecords } from "../src/model-gateway/key-records.ts";
import { acquireNodeLock, NodeLockUnavailableError } from "../src/actions/node-lock.ts";
import { SteppedClock, settleWith } from "./support/gateway-balancers.mts";
import { deferred, nextShutdownMessage, privateShutdownRoot, shutdownFixture } from "./support/shutdown-fixture.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { fakeKeys } from "./support/fake-keys.mts";
import { fixtureWindowsPrivacy, privateFixtureTest } from "./support/native-private-fixture.mts";

const options = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const never = () => new Promise<void>(() => undefined);
const failures = ["throw", "reject", "hang"] as const;
void test("stop cancels a pending review listener and holds the lock through close", options, async context => {
  const bindClosing = deferred(), bindClosed = deferred(), closing = deferred(), closed = deferred();
  const server = new Server();
  context.mock.method(server, "listen", () => server);
  context.mock.method(server, "close", (callback: () => void) => {
    bindClosing.resolve();
    void bindClosed.promise.then(callback);
    return server;
  });
  let started = false, released = false;
  const connector = shutdownFixture({ nodeLock: { path: "/unused", release() { released = true; return Promise.resolve(); } } });
  const starting = connector.startLocalReviewHistory(async (_credential, signal) => {
    await assert.rejects(listenOwnerOnly(server, "/unused", undefined, signal), { name: "AbortError" });
    started = true;
    return { async close() { closing.resolve(); await closed.promise; } };
  }, new AbortController().signal);
  await Promise.resolve();
  const stopping = connector.stop();
  try {
    await Promise.race([bindClosing.promise, starting.then(() => assert.fail("bind settled before close"))]);
    await turn();
    assert.equal(started, false);
    bindClosed.resolve();
    await closing.promise;
    await turn();
    assert.equal(released, false);
  } finally { bindClosed.resolve(); closed.resolve(); }
  await Promise.all([starting, stopping]);
  assert.equal(released, true);
});
void test("startup cancellation closes the review port before the node lock is released", options, async (context) => {
  const gateway = createReviewGateway({ role: "client", relayUrl: "ws://127.0.0.1:1", listenPort: 0 },
    "fixture", () => undefined);
  const startup = new AbortController();
  let listenPort: number | undefined;
  const emit = Reflect.get(Server.prototype, "emit");
  context.mock.method(Server.prototype, "emit", function (this: Server, event: string | symbol, ...args: unknown[]) {
    const address = event === "listening" ? this.address() : undefined;
    if (address && typeof address !== "string") { listenPort = address.port; startup.abort(); }
    return Reflect.apply(emit, this, [event, ...args]) === true;
  });
  let released = false;
  const connector = shutdownFixture({ stopReviewGateway: gateway.stop, nodeLock: {
    path: "/unused",
    async release() {
      assert.ok(listenPort);
      const peer = connect({ host: "127.0.0.1", port: listenPort });
      try { await assert.rejects(once(peer, "connect"), { code: "ECONNREFUSED" }); }
      finally { peer.destroy(); }
      released = true;
    },
  } });
  try {
    await gateway.start(startup.signal);
    await connector.stop();
    assert.equal(released, true);
  } finally {
    await gateway.stop();
  }
});

function breakStep(kind: typeof failures[number]) {
  if (kind === "throw") throw new Error("fixture synchronous failure");
  return kind === "hang" ? never() : Promise.reject(new Error("fixture rejection"));
}

void test("a clean process reaches natural exit without a watchdog diagnostic", options, async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./gateway-shutdown-probe.mts", import.meta.url)), "/unused", "quiet"], { stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true });
  let stdout = "";
  let stderr = "";
  assert.ok(child.stdout !== null && child.stderr !== null);
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  assert.equal((await once(child, "close"))[0], 0);
  assert.match(stdout, /natural exit/u);
  assert.doesNotMatch(stderr, /shutdown deadline/u);
});

void test("quiet and repeated shutdowns finish without advancing timers or forcing exit", options, async () => {
  const clock = new SteppedClock();
  const exits: number[] = [];
  const codes: number[] = [];
  const unref: unknown[] = [];
  const budget = new ShutdownBudget(clock);
  const shutdown = shutdownConnector({ budget, connectorStop: () => Promise.resolve(), relayClose: () => undefined,
    gatewayStop: () => undefined, codexStop: () => undefined, exit: (code) => exits.push(code),
    setExitCode: (code) => codes.push(code), unref: (timer) => unref.push(timer) });
  shutdown.arm();
  const first = shutdown.run();
  assert.equal(shutdown.run(), first);
  assert.deepEqual(await first, []);
  assert.equal(clock.now(), 0);
  assert.deepEqual(exits, []);
  assert.equal(codes.at(-1), 0);
  assert.equal(unref.length, 2);
});

for (const seam of ["relay", "connector", "gateway", "codex"] as const) for (const kind of failures.filter(failure => seam !== "connector" || failure !== "throw")) {
  void test(`${seam} ${kind} still runs every executable cleanup step`, options, async () => {
    const clock = new SteppedClock();
    const events: string[] = [];
    let code = -1;
    const step = (name: string) => { events.push(name); if (name === seam) return breakStep(kind); return undefined; };
    const shutdown = shutdownConnector({ budget: new ShutdownBudget(clock), connectorStop: async () => { await step("connector"); },
      relayClose: () => step("relay"), gatewayStop: () => step("gateway"), codexStop: () => step("codex"),
      unref: () => undefined, exit: () => assert.fail("cleanup exceeded its budget"), setExitCode: (value) => { code = value; } });
    const pending = await settleWith(clock, shutdown.run());
    assert.deepEqual(events, ["connector", "relay", "gateway", "codex"]);
    assert.equal(code, 1);
    assert.equal(pending.length, kind === "hang" ? 1 : 0);
  });
}

for (const seam of ["harness stop", "reset start", "reset stop", "key drain", "move drain", "lock release"] as const) for (const kind of failures.filter(failure => failure !== "throw" || seam === "harness stop" || seam === "key drain")) {
  void test(`${seam} ${kind} still runs later connector cleanup`, options, async () => {
    const clock = new SteppedClock();
    const budget = new ShutdownBudget(clock, () => { throw new Error("fixture diagnostic failure"); });
    const events: string[] = [];
    const step = (name: string) => { events.push(name); if (name === seam) return breakStep(kind); return undefined; };
    const connector = shutdownFixture({ shutdown: budget,
      harness: { current: () => undefined, refresh: () => undefined, stop: () => Promise.resolve(step("harness stop")) },
      fleetSettings: { receive: () => undefined, sample: () => { throw new Error("unused sample"); }, stop: () => undefined,
        startReset: async () => { await step("reset start"); }, stopReset: async () => { await step("reset stop"); } },
      gatewayKeys: fakeKeys("client", { stop: () => Promise.resolve(step("key drain")) }).keys,
      recordedMove: { open: () => undefined, ended: () => undefined, stop: async () => { await step("move drain"); } },
      nodeLock: { path: "/unused", release: async () => { await step("lock release"); } },
    });
    connector.start();
    await turn();
    const stopping = connector.stop();
    assert.equal(connector.stop(), stopping);
    const failure = await settleWith(clock, stopping.then(() => undefined, (error: unknown) => error));
    if (seam === "reset start" && kind !== "hang") assert.equal(failure, undefined);
    else assert.ok(failure instanceof Error);
    if (seam === "harness stop" && kind === "hang") assert.match((failure as Error).message, /harness stop timed out/u);
    for (const expected of ["reset stop", "key drain", "move drain"]) assert.ok(events.includes(expected));
    assert.equal(events.includes("lock release"), seam !== "key drain" && seam !== "move drain");
    if (seam === "key drain" || seam === "move drain") assert.ok(budget.pending.has("lock release"));
  });
}

for (const revoked of [false, true]) for (const stderrThrows of [false, true]) {
  void test(`watchdog preserves revocation ${revoked} with stderr failure ${stderrThrows}`, options, async () => {
    const clock = new SteppedClock();
    const budget = new ShutdownBudget(clock);
    const lines: string[] = [];
    const exits: number[] = [];
    const shutdown = shutdownConnector({ budget, connectorStop: never, relayClose: () => undefined,
      gatewayStop: () => { throw new Error("late cleanup failure"); }, codexStop: () => undefined,
      unref: () => undefined, setExitCode: () => undefined, exit: (code) => exits.push(code),
      stderr: (line) => { lines.push(line); if (stderrThrows) throw new Error("stderr closed"); } });
    shutdown.arm(revoked);
    clock.advance(300);
    shutdown.arm();
    const result = await settleWith(clock, shutdown.run());
    assert.ok(result.includes("connector stop"));
    while (clock.fireNext()) await turn();
    assert.equal(clock.now(), SHUTDOWN_HARD_MS);
    assert.deepEqual(exits, [revoked ? 3 : 1]);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /pending: connector stop/u);
  });
}

void privateFixtureTest("a stepped drain timeout holds the real lock until the watchdog exits the holder", options, async (context) => {
  const { root, onCleanup } = await privateShutdownRoot(context, "cairn-drain-timeout-");
  const child = spawn(process.execPath, [fileURLToPath(new URL("./gateway-shutdown-probe.mts", import.meta.url)), root, "holder"], { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true });
  const closed = once(child, "close");
  onCleanup(async () => { child.kill("SIGKILL"); await closed; });
  const messages: unknown[] = [];
  child.on("message", (message) => messages.push(message));
  assert.equal(await nextShutdownMessage(child), "ready");
  const exchange = async (command: string) => { const answer = nextShutdownMessage(child); child.send(command); await answer; };
  await exchange("stop");
  await exchange("tick");
  while (!messages.some((message) => typeof message === "object" && message !== null && "pending" in message)) await nextShutdownMessage(child);
  assert.ok(messages.includes("gateway stopped"));
  await assert.rejects(acquireNodeLock({ stateRoot: root, nodeId: "gateway", onCompromised: () => undefined }), NodeLockUnavailableError);
  // A previous tick's acknowledgement can arrive before the watchdog diagnostic.
  child.send("tick");
  while (!messages.some((message) => typeof message === "string" && /pending: key drain, lock release/u.test(message))) await nextShutdownMessage(child);
  child.send("tick");
  assert.equal((await closed)[0], 1);
  const successor = await acquireNodeLock({ stateRoot: root, nodeId: "gateway", onCompromised: () => undefined });
  try { assert.ok((await new GatewayKeyRecords({ path: join(root, "records", "keys.json"), windowsPrivacy: fixtureWindowsPrivacy }).read()).some((record) => record.nodeId === "departed" && "key" in record)); }
  finally { await successor.release(); }
});

void test("a late key drain keeps its reserve and never releases the lock after timing out", options, async () => {
  const clock = new SteppedClock();
  const budget = new ShutdownBudget(clock);
  const resume = deferred();
  let released = false;
  const connector = shutdownFixture({ shutdown: budget,
    harness: { current: () => undefined, refresh: () => undefined, stop: () => { clock.advance(6_000); return Promise.resolve(); } },
    gatewayKeys: fakeKeys("client", { stop: () => resume.promise }).keys,
    nodeLock: { path: "/unused", release: () => { released = true; return Promise.resolve(); } },
  });
  const failure = await settleWith(clock, connector.stop().then(() => undefined, (error: unknown) => error));
  assert.ok(failure instanceof Error);
  assert.equal(clock.now(), 8_500);
  resume.resolve();
  await turn();
  assert.equal(released, false);
  assert.ok(budget.pending.has("lock release"));
});

void test("revocation outranks cleanup failures and every failure remains observable", options, async () => {
  const clock = new SteppedClock();
  const observed: unknown[] = [];
  const budget = new ShutdownBudget(clock, (error) => observed.push(error));
  const first = new Error("fixture first failure");
  const later = new Error("fixture later failure");
  let code = -1;
  const shutdown = shutdownConnector({ budget, connectorStop: () => Promise.reject(first), relayClose: () => undefined,
    gatewayStop: () => { throw later; }, codexStop: () => undefined, unref: () => undefined,
    setExitCode: (value) => { code = value; }, exit: () => assert.fail("natural shutdown forced exit") });
  shutdown.arm(true);
  assert.deepEqual(await shutdown.run(), []);
  assert.deepEqual(observed, [first, later]);
  assert.equal(code, 3);
});

void test("a referenced handle after clean cleanup forces failure even when stderr never finishes", options, async () => {
  const { port1, port2 } = new MessageChannel();
  port1.on("message", () => undefined);
  try {
    const clock = new SteppedClock();
    const exits: number[] = [];
    const lines: string[] = [];
    const shutdown = shutdownConnector({ budget: new ShutdownBudget(clock), connectorStop: () => Promise.resolve(),
      relayClose: () => undefined, gatewayStop: () => undefined, codexStop: () => undefined, unref: () => undefined,
      setExitCode: () => undefined, exit: (code) => exits.push(code), stderr: (line) => { lines.push(line); return never(); } });
    assert.deepEqual(await shutdown.run(), []);
    assert.deepEqual(exits, []);
    while (clock.fireNext()) await turn();
    assert.deepEqual(exits, [1]);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /pending: none/u);
  } finally { port1.close(); port2.close(); }
});

void test("CAI-5869: the connector's hard deadline ends it before a Windows stop's grace runs out", () => {
  assert.ok(SHUTDOWN_HARD_MS < WINDOWS_GRACEFUL_STOP_SECONDS * 1000, `${String(SHUTDOWN_HARD_MS)} ms must be below the ${String(WINDOWS_GRACEFUL_STOP_SECONDS)} s grace`);
});
