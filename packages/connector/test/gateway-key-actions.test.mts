import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { HerdrDaemonClient } from "@cairn/herdr-client";
import { withServiceCommandPolicy } from "@cairn/host-service";
import { currentWindowsScriptSignal } from "@cairn/host-service/windows-powershell";
import { parseConnectorFrame, type ConnectorActionReplyFrame, type ConnectorActionRequestFrame } from "@cairn/contract/fleet";
import { ActionExecutor, type ActionControlLink } from "../src/actions/executor.ts";
import { FleetConnector } from "../src/index.ts";
import { machineGatewayKeys, type GatewayKeyActions } from "../src/model-gateway/key-actions.ts";
import { powershellPrivacy } from "../src/model-gateway/windows-privacy.ts";
import { BalancerKeyAdmin } from "../src/model-gateway/balancer-keys.ts";
import { FakeBalancers, SteppedClock } from "./support/gateway-balancers.mts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket } from "./support/fake-socket.mts";
import { fakeKeys, KEY, PRINT } from "./support/fake-keys.mts";
import { fixtureWindowsPrivacy, makePrivateFixtureDirectory, privateFixtureTest, profileScratchParent } from "./support/native-private-fixture.mts";

const options = { timeout: 10_000 };
const NODE_ID = "node-gateway-keys";

void test("expired queued administrator work never starts and the following action can run", options, async () => {
  const clock = new SteppedClock();
  const balancers = new FakeBalancers({ claude: "gw-teamclaude", codex: "gw-codex-lb" });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let blocked = false;
  const admin = new BalancerKeyAdmin({
    clock, ports: { claude: 3456, codex: 2455 }, probes: balancers.probes,
    containers: { claude: "gw-teamclaude", codex: "gw-codex-lb" },
    docker: async (...argumentsList) => {
      if (!blocked) { blocked = true; entered.resolve(); await release.promise; }
      return await balancers.docker(...argumentsList);
    },
  });
  const keys = machineGatewayKeys({ nodeId: NODE_ID, clientKeyPath: "/unused", admin });
  const replies = new Map<string, ReturnType<typeof Promise.withResolvers<ConnectorActionReplyFrame>>>();
  const link: ActionControlLink = { send: (text) => {
    const frame = parseConnectorFrame(text);
    if (frame.type === "connector.action.reply") replies.get(frame.requestId)?.resolve(frame);
  } };
  const executor = new ActionExecutor({
    nodeId: NODE_ID, client: unusedDaemonClient(), maxBudgetMilliseconds: 60_000,
    maxOutstandingActions: 8, clock: () => clock.now(), isCurrentLink: () => true, gatewayKeys: keys,
    timer: (callback, delay) => { const timer = clock.setTimeout(callback, delay); return () => clock.clearTimeout(timer); },
  });
  const receive = (frame: ConnectorActionRequestFrame) => {
    const reply = Promise.withResolvers<ConnectorActionReplyFrame>();
    replies.set(frame.requestId, reply); executor.receive(frame, link); return reply.promise;
  };
  try {
    const first = receive(request("gateway.key.issue", { nodeId: "alpha" }));
    await entered.promise;
    const expired = receive({ ...request("gateway.keys.reconcile", { admitted: [NODE_ID] }), budgetMs: 1 });
    clock.fireNext();
    const expiredReply = await expired;
    assert.equal(expiredReply.outcome, "refused");
    assert.deepEqual(expiredReply.outcome === "refused" ? expiredReply.reason : undefined, { code: "budget-expired" });
    const following = receive({ ...request("gateway.key.issue", { nodeId: "beta" }), requestId: "following" });
    release.resolve();
    assert.equal((await first).outcome, "ok");
    assert.equal((await following).outcome, "ok");
    await admin.whenIdle();
    assert.equal(balancers.calls.length, 12, "only the two valid issues reach Docker");
    assert.ok(balancers.names().claude.every((name) => !name.includes(NODE_ID)));
  } finally { release.resolve(); executor.stop(); await admin.stop(); }
});

void privateFixtureTest("a hung Gemini step leaves time for the executor to send legacy reconciliation", options, async context => {
  const directory = await makePrivateFixtureDirectory("cairn-key-reply-", profileScratchParent());
  context.after(() => rm(directory, { recursive: true, force: true }));
  const clock = new SteppedClock();
  const balancers = new FakeBalancers({ claude: "gw-teamclaude", codex: "gw-codex-lb" });
  const entered = Promise.withResolvers<void>();
  const admin = new BalancerKeyAdmin({ clock, docker: balancers.docker, probes: balancers.probes,
    ports: { claude: 3456, codex: 2455 }, containers: { claude: "gw-teamclaude", codex: "gw-codex-lb" },
    keyRecords: { path: join(directory, "keys.json"), windowsPrivacy: fixtureWindowsPrivacy },
    findGemini: () => Promise.resolve({ selected: true, port: 8317, open: () => {
      entered.resolve();
      return new Promise(() => {});
    } }),
  });
  const keys = machineGatewayKeys({ nodeId: NODE_ID, clientKeyPath: join(directory, "client"), admin });
  const frame = { ...request("gateway.keys.reconcile", { admitted: [NODE_ID], generation: 1 }), budgetMs: 2_000 };
  const reply = send(keys, frame, clock);
  await entered.promise;
  assert.ok(clock.fireNext());
  const { reply: result } = await reply;
  assert.ok(result.outcome === "ok" && result.action === "gateway.keys.reconcile");
  assert.ok("claude" in result.result && result.result.claude?.available && result.result.codex?.available);
  assert.equal(result.result.gemini?.available, false);
  assert.ok(clock.now() < frame.budgetMs);
  await admin.stop();
});

function unusedDaemonClient(): HerdrDaemonClient {
  return new HerdrDaemonClient({
    nodeId: NODE_ID,
    stateFeedUrl: "unix:///gateway-keys-test",
    callDeadlineMs: 5_000,
    maxReplyFrameBytes: 1_048_576,
    clock: () => 1_000,
    socketFactory: () => {
      throw new Error("a gateway key action never reaches the daemon");
    },
  });
}

async function send(keys: GatewayKeyActions, request: ConnectorActionRequestFrame, clock?: SteppedClock): Promise<Readonly<{ reply: ConnectorActionReplyFrame; diagnostics: string[] }>> {
  const arrived = new EventEmitter();
  const diagnostics: string[] = [];
  const link: ActionControlLink = {
    send: (text) => {
      const frame = parseConnectorFrame(text);
      if (frame.type === "connector.action.reply") arrived.emit("reply", frame);
    },
  };
  const executor = new ActionExecutor({
    nodeId: NODE_ID,
    client: unusedDaemonClient(),
    maxBudgetMilliseconds: 60_000,
    maxOutstandingActions: 8,
    clock: () => clock?.now() ?? 1_000,
    ...(clock === undefined ? {} : { timer: (callback: () => void, delay: number) => {
      const timer = clock.setTimeout(callback, delay);
      return () => clock.clearTimeout(timer);
    } }),
    isCurrentLink: (candidate) => candidate === link,
    gatewayKeys: keys,
    onDiagnostic: (message, error) => diagnostics.push(`${message} ${String(error)}`),
  });
  const replied = once(arrived, "reply");
  executor.receive(request, link);
  const [reply] = await replied as [ConnectorActionReplyFrame];
  executor.stop();
  return { reply, diagnostics };
}

function request<TAction extends "gateway.key.issue" | "gateway.key.store" | "gateway.keys.reconcile">(
  action: TAction,
  payload: Extract<ConnectorActionRequestFrame, { action: TAction }>["payload"],
): ConnectorActionRequestFrame {
  return { type: "connector.action.request", requestId: `${action}-1`, nodeId: NODE_ID, budgetMs: 50_000, fence: 0, daemonGeneration: 0, action, payload } as ConnectorActionRequestFrame;
}

function advertised(keys: GatewayKeyActions): readonly string[] {
  return new ActionExecutor({
    nodeId: NODE_ID,
    client: unusedDaemonClient(),
    maxBudgetMilliseconds: 60_000,
    maxOutstandingActions: 8,
    isCurrentLink: () => true,
    gatewayKeys: keys,
  }).advertisedActions().filter((action) => action.startsWith("gateway."));
}

void test("a client machine offers only the store; the gateway machine offers all three", options, () => {
  assert.deepEqual(advertised(fakeKeys("client").keys), ["gateway.key.store"]);
  assert.deepEqual(advertised(fakeKeys("gateway").keys), ["gateway.key.issue", "gateway.key.store", "gateway.keys.reconcile"]);
});

void test("a store writes the key it carries and replies with the fingerprint it read back", options, async () => {
  const { keys, recorded } = fakeKeys("client");
  const { reply } = await send(keys, request("gateway.key.store", { key: KEY }));
  assert.deepEqual(recorded.stored, [KEY]);
  assert.ok(reply.outcome === "ok" && reply.action === "gateway.key.store");
  assert.deepEqual(reply.result, { stored: true, fingerprint: PRINT });
});

void test("a store that could not be written is refused by code alone, and nothing logged names the key", options, async () => {
  const { keys } = fakeKeys("client", { store: async () => await Promise.resolve(undefined) });
  const { reply, diagnostics } = await send(keys, request("gateway.key.store", { key: KEY }));
  assert.deepEqual(reply.outcome === "refused" ? reply.reason : undefined, { code: "gateway-key-unwritable" });
  assert.ok(!JSON.stringify(reply).includes(KEY));
  assert.ok(diagnostics.every((line) => !line.includes(KEY)));
});

void test("a hung Windows member store cancels its ACL check before the action expires", options, async context => {
  const clock = new SteppedClock();
  const started = Promise.withResolvers<void>();
  const exit = Promise.withResolvers<{ exitCode: number; stdout: string; stderr: string }>();
  const aborted = { exitCode: 1, stdout: "", stderr: "" };
  context.mock.method(AbortSignal, "timeout", (remaining: number) => {
    const controller = new AbortController();
    clock.setTimeout(() => controller.abort(), remaining);
    return controller.signal;
  });
  const keys = machineGatewayKeys({ nodeId: NODE_ID, clientKeyPath: "/unused", write: { platform: "win32", windowsPrivacy: powershellPrivacy() } });
  const pending = withServiceCommandPolicy({
    capture: () => {
      currentWindowsScriptSignal()?.addEventListener("abort", () => exit.resolve(aborted), { once: true });
      started.resolve();
      return exit.promise;
    },
    session: () => assert.fail("expected standalone ACL check"),
  }, () => send(keys, { ...request("gateway.key.store", { key: KEY }), budgetMs: 2_000 }, clock));
  try {
    await started.promise;
    assert.ok(clock.fireNext());
    assert.equal(clock.now(), 1_000);
    const { reply } = await pending;
    assert.deepEqual(reply.outcome === "refused" ? reply.reason : undefined, { code: "gateway-key-unwritable" });
  } finally { exit.resolve(aborted); }
});

void test("an issue on the gateway machine returns the accepted key for the named machine", options, async () => {
  const { keys, recorded } = fakeKeys("gateway");
  const { reply } = await send(keys, request("gateway.key.issue", { nodeId: "alpha", inUseFingerprint: PRINT }));
  assert.deepEqual(recorded.issued, ["alpha"]);
  assert.deepEqual(recorded.inUse, [PRINT]);
  assert.ok(reply.outcome === "ok" && reply.action === "gateway.key.issue");
  assert.deepEqual(reply.result, { key: KEY });
});

void test("a client machine answers an issue as unsupported, never minting", options, async () => {
  const { keys, recorded } = fakeKeys("client");
  const { reply } = await send(keys, request("gateway.key.issue", { nodeId: "alpha" }));
  assert.equal(reply.outcome, "unsupported");
  assert.deepEqual(recorded.issued, []);
});

void test("a reconcile on the gateway machine passes the admitted machines and returns the listing", options, async () => {
  const { keys, recorded } = fakeKeys("gateway");
  const admitted = ["gateway", "alpha"];
  const { reply } = await send(keys, request("gateway.keys.reconcile", { admitted }));
  assert.deepEqual(recorded.reconciled, [admitted]);
  assert.ok(reply.outcome === "ok" && reply.action === "gateway.keys.reconcile");
  assert.deepEqual(reply.result, { claude: { available: false }, codex: { available: true, keys: [{ nodeId: "gateway", fingerprint: PRINT, accepted: true }] } });
});

void test("the hello carries the key report, and only the report", options, () => {
  const socket = fakeSocket();
  const { keys } = fakeKeys("client");
  const connector = new FleetConnector({
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: { nodeId: NODE_ID, secret: "gateway-keys-secret-value" },
    daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
    session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 65_536, reobserveBudget: 4, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
    feedSource: { nodeId: NODE_ID, subscribe: () => () => undefined },
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    socketFactory: () => socket,
    observationFactory: fakeObservations().factory,
    daemonClient: unusedDaemonClient(),
    gatewayKeys: keys,
  });
  try {
    connector.start();
    socket.open();
    const hello = parseConnectorFrame(socket.sent[0] ?? "");
    assert.ok(hello.type === "connector.hello");
    assert.deepEqual(hello.gatewayKey, { state: "missing" });
    assert.ok(hello.capabilities?.includes("gateway.key.store"));
    assert.equal(hello.capabilities?.includes("gateway.key.issue"), false);
  } finally {
    void connector.stop();
  }
});
