import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, IncomingMessage } from "node:http";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_RELAY_TIMINGS, MODEL_RELAY_REFUSAL_HEADER, MODEL_RELAY_REGISTRY_V2_HEADER, MODEL_RELAY_STREAM_PATH } from "@cairn/model-relay";
import { relayWebSocket } from "../src/model-gateway/bridge.ts";
import type { CairnConfig } from "@cairn/contract/config";
import type { LaunchRouteOutcome } from "../src/actions/launch-flags.ts";
import { LaunchRouteTable } from "../src/launch-routes.ts";
import { GatewayStreamPool, POOL_BALANCER_PROBE_MILLISECONDS } from "../src/model-gateway/gateway-pool.ts";
import { ClaudeSettingsFiles } from "../src/model-gateway/claude-settings-files.ts";
import { probeBalancerPort, probeRelayStream } from "../src/model-gateway/probe.ts";
import { HerdrRestoreGate } from "../src/model-gateway/herdr-restore-gate.ts";
import { launchArgsWith } from "./support/subscription-launch.mts";
import { launchRoutesWith, ModelGateway } from "../src/model-gateway/index.ts";
import { answering } from "./support/answering-balancer.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import {
  echo, FLEET_SECRET, freePort, GATEWAY_SECRET, portOf, startBalancer, startRelay, StepClock, until, type Balancer, type RelayHarness,
} from "./support/relay-harness.mts";

const options = { timeout: CONNECTOR_TEST_HANG_CEILING_MS, skip: process.platform === "win32" ? "POSIX owner and mode checks" : false };

type GatewayConfig = NonNullable<NonNullable<CairnConfig["connector"]>["modelGateway"]>;

type Scratch = Readonly<{ root: string; keyPath: string; caPath: string; routeDirectory: string }>;

function scratch(): Scratch {
  const root = mkdtempSync(join(tmpdir(), "cairn-gateway-probe-"));
  const keyPath = join(root, "gateway-client-key");
  writeFileSync(keyPath, "clk-gateway-key-0123456789\n", { mode: 0o600 });
  const caPath = join(root, "teamclaude-ca.pem");
  writeFileSync(caPath, "-----BEGIN CERTIFICATE-----\n", { mode: 0o644 });
  return { root, keyPath, caPath, routeDirectory: join(root, "state", "gateway-routes") };
}

/** Far above any probe here, so only the hop, never the spawn's budget, decides these outcomes. */
const WAIT_MS = 10_000;

function gatewayFor(paths: Scratch, clock: StepClock, config: GatewayConfig, secret: string,
  onDiagnostic: (message: string) => void = () => undefined, geminiRestoreGate?: HerdrRestoreGate): ModelGateway {
  return new ModelGateway({
    ...(geminiRestoreGate === undefined ? {} : { geminiRestoreGate }),
    config,
    secret,
    nodeId: "probe-node",
    stateRoot: join(paths.root, "state"),
    claudeHome: paths.root,
    clock,
    onDiagnostic,
  });
}

function settingsFiles(paths: Scratch): readonly string[] {
  return existsSync(paths.routeDirectory) ? readdirSync(paths.routeDirectory) : [];
}

function assertRefused(outcome: LaunchRouteOutcome): void {
  assert.equal(outcome.accepted, false);
  assert.equal(!outcome.accepted && outcome.code, "gateway-unreachable");
}

type Fleet = Readonly<{
  paths: Scratch;
  harness: RelayHarness;
  balancer: Balancer;
  pool: GatewayStreamPool;
  gateway: ModelGateway;
  /** The probe's own clock, so a timer it leaves behind is not hidden among the relay's. */
  probeClock: StepClock;
  diagnostics: readonly string[];
  close(): Promise<void>;
}>;

/** A fleet machine in client mode, with every hop up: the relay, the gateway machine's pool, and the balancer. */
async function startClientFleet(codexAvailable = true, supportsRegistryVersion?: (version: number) => boolean, gemini = false): Promise<Fleet> {
  const paths = scratch();
  const harness = await startRelay(2, supportsRegistryVersion);
  const balancer = await startBalancer(answering(echo));
  const pool = new GatewayStreamPool({
    relayUrl: harness.relayUrl,
    secret: GATEWAY_SECRET,
    ports: { claude: balancer.port, codex: codexAvailable ? balancer.port : await freePort() },
    clock: harness.clock,
  });
  pool.start();
  await until(() => harness.relay.counts().idlePool === 2);
  const probeClock = new StepClock();
  const diagnostics: string[] = [];
  const gateway = gatewayFor(paths, probeClock, {
    mode: "client",
    relayUrl: harness.relayUrl,
    clientKeyPath: paths.keyPath,
    claude: { port: await freePort(), caCertPath: paths.caPath },
    codex: { port: await freePort() },
    ...(gemini ? { gemini: { port: await freePort() } } : {}),
  }, FLEET_SECRET, message => diagnostics.push(message));
  return {
    paths, harness, balancer, pool, gateway, probeClock, diagnostics,
    close: async () => {
      await pool.stop();
      await balancer.close();
      await harness.close();
      rmSync(paths.root, { recursive: true, force: true });
    },
  };
}

const table = new LaunchRouteTable({});

/** The gateway is told its ports before it binds them, so one taken in between means a new fleet on other ports. */
async function startFleetOnFreePorts(begin: (fleet: Fleet) => Promise<void>): Promise<Fleet> {
  for (let attempt = 1; ; attempt++) {
    const fleet = await startClientFleet(true, undefined, true);
    try {
      await begin(fleet);
      return fleet;
    } catch (error: unknown) {
      // A taken Gemini port is reported as a diagnostic, not thrown.
      const taken = (error as NodeJS.ErrnoException).code === "EADDRINUSE" ||
        fleet.diagnostics.includes("Gemini relay client port unavailable");
      await fleet.gateway.stop();
      await fleet.close();
      if (!taken || attempt === 3) throw error;
    }
  }
}

void test("a spawn starts when the relay, the gateway machine's stream and the balancer are all up", options, async () => {
  const fleet = await startClientFleet();
  try {
    const claude = await launchArgsWith(table, fleet.gateway, "claude", "w1:p1", WAIT_MS, fleet.gateway.route);
    assert.equal(claude.accepted, true);
    const codex = await launchArgsWith(table, fleet.gateway, "codex", "w1:p2", WAIT_MS, fleet.gateway.route);
    assert.equal(codex.accepted, true);
    assert.deepEqual([claude, codex].map(route => route.accepted && route.gateway), [true, true], "the lane start reads this");
    assert.equal(fleet.probeClock.pending(), 0, "every probe clears its timer");
  } finally {
    await fleet.close();
  }
});

void test("a spawn refuses when the relay is down, and starts while it is up", options, async () => {
  const fleet = await startClientFleet();
  try {
    assert.equal((await launchArgsWith(table, fleet.gateway, "codex", "w1:p1", WAIT_MS, fleet.gateway.route)).accepted, true);
    await fleet.harness.close();
    assertRefused(await launchArgsWith(table, fleet.gateway, "claude", "w1:p2", WAIT_MS, fleet.gateway.route));
    assertRefused(await launchArgsWith(table, fleet.gateway, "codex", "w1:p3", WAIT_MS, fleet.gateway.route));
    assert.deepEqual(settingsFiles(fleet.paths), []);
    assert.equal(fleet.probeClock.pending(), 0, "every probe clears its timer");
  } finally {
    await fleet.close();
  }
});

void test("a spawn refuses when the gateway machine has no stream open to the relay, and starts while it has", options, async () => {
  const fleet = await startClientFleet();
  try {
    assert.equal((await launchArgsWith(table, fleet.gateway, "codex", "w1:p1", WAIT_MS, fleet.gateway.route)).accepted, true);
    await fleet.pool.stop();
    await until(() => fleet.harness.relay.counts().idlePool === 0);
    assertRefused(await launchArgsWith(table, fleet.gateway, "claude", "w1:p2", WAIT_MS, fleet.gateway.route));
    assert.deepEqual(settingsFiles(fleet.paths), []);
    assert.equal(fleet.probeClock.pending(), 0, "every probe clears its timer");
  } finally {
    await fleet.close();
  }
});

void test("a spawn refuses when the balancer is down, and starts while it is up", options, async () => {
  const fleet = await startClientFleet();
  try {
    assert.equal((await launchArgsWith(table, fleet.gateway, "codex", "w1:p1", WAIT_MS, fleet.gateway.route)).accepted, true);
    await until(() => fleet.harness.relay.counts().idlePool === 2);
    await fleet.balancer.close();
    assertRefused(await launchArgsWith(table, fleet.gateway, "claude", "w1:p2", WAIT_MS, fleet.gateway.route));
    assert.deepEqual(settingsFiles(fleet.paths), []);
    assert.equal(fleet.probeClock.pending(), 0, "every probe clears its timer");
  } finally {
    await fleet.close();
  }
});

void test("on the gateway machine a spawn refuses when its own balancer is down, and starts while it is up", options, async () => {
  const paths = scratch();
  const harness = await startRelay(2);
  const balancer = await startBalancer(answering(echo));
  try {
    const probeClock = new StepClock();
    const gateway = gatewayFor(paths, probeClock, {
      mode: "gateway",
      relayUrl: harness.relayUrl,
      clientKeyPath: paths.keyPath,
      claude: { port: balancer.port, caCertPath: paths.caPath },
      codex: { port: await freePort() },
    }, GATEWAY_SECRET);
    assert.equal((await launchArgsWith(table, gateway, "claude", "w1:p1", WAIT_MS, gateway.route)).accepted, true);
    await balancer.close();
    assertRefused(await launchArgsWith(table, gateway, "claude", "w1:p2", WAIT_MS, gateway.route));
    assert.equal(probeClock.pending(), 0, "every probe clears its timer");
  } finally {
    await balancer.close();
    await harness.close();
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test("a machine with no model gateway launches with its configured route and probes nothing", options, async () => {
  const configured = new LaunchRouteTable({ codex: { label: "codex-lb", modelProvider: "codex-lb" } });
  const paths = scratch();
  const files = new ClaudeSettingsFiles({ routeDirectory: paths.routeDirectory });
  const outcome = launchArgsWith(configured, undefined, "codex", "w1:p1", WAIT_MS, files);
  assert.equal(outcome instanceof Promise, false, "no gateway means no probe to wait for");
  assert.deepEqual(outcome, configured.launchArgs("codex"));
  try {
    const claude = await launchArgsWith(configured, undefined, "claude", "w1:p1", WAIT_MS, files, paths.root);
    assert.deepEqual(JSON.parse(readFileSync(claude.accepted ? claude.flags[1]! : "", "utf8")), { tui: "default" });
  } finally {
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test("the live relay probe reports v2 support even without a gateway pool", options, async () => {
  const fleet = await startClientFleet();
  try {
    const probe = () => probeRelayStream({ relayUrl: fleet.harness.relayUrl, secret: FLEET_SECRET,
      balancer: "claude", clock: fleet.probeClock, waitMs: WAIT_MS });
    assert.deepEqual(await probe(), { reachable: true, readsRegistryV2: true });
    await fleet.pool.stop();
    await until(() => fleet.harness.relay.counts().poolLegs === 0);
    assert.deepEqual(await probe(), { reachable: false, hop: "gateway", detail: "gateway-offline (503)", readsRegistryV2: true });
  } finally {
    await fleet.close();
  }
});

void test("a v1-only relay omits the capability on upgrades and refusals", options, async () => {
  const fleet = await startClientFleet(true, version => version === 1);
  const url = new URL(MODEL_RELAY_STREAM_PATH, fleet.harness.relayUrl);
  url.searchParams.set("balancer", "claude");
  const probe = () => probeRelayStream({ relayUrl: fleet.harness.relayUrl, secret: FLEET_SECRET,
    balancer: "claude", clock: fleet.probeClock, waitMs: WAIT_MS });
  try {
    const upgrade = relayWebSocket(url, FLEET_SECRET, fleet.probeClock);
    try {
      const events: unknown[] = await once(upgrade, "upgrade");
      const [response] = events;
      assert.ok(response instanceof IncomingMessage);
      assert.equal(response.statusCode, 101);
      assert.equal(response.headers[MODEL_RELAY_REGISTRY_V2_HEADER], undefined);
    } finally {
      upgrade.on("error", () => undefined);
      upgrade.terminate();
    }
    assert.deepEqual(await probe(), { reachable: true, readsRegistryV2: false });
    await fleet.pool.stop();
    await until(() => fleet.harness.relay.counts().poolLegs === 0);
    const refused = relayWebSocket(url, FLEET_SECRET, fleet.probeClock);
    try {
      const events: unknown[] = await once(refused, "unexpected-response");
      const [, response] = events;
      assert.ok(response instanceof IncomingMessage);
      response.resume();
      assert.equal(response.statusCode, 503);
      assert.equal(response.headers[MODEL_RELAY_REGISTRY_V2_HEADER], undefined);
    } finally {
      refused.on("error", () => undefined);
      refused.terminate();
    }
    assert.deepEqual(await probe(), { reachable: false, hop: "gateway", detail: "gateway-offline (503)", readsRegistryV2: false });
  } finally {
    await fleet.close();
  }
});

void test("relay refusals require a matching reason and status to advertise v2", options, async () => {
  for (const { status, reason, hop, readsRegistryV2 } of [
    { status: 503, reason: "unreadable", hop: "relay", readsRegistryV2: false },
    { status: 503, reason: "gateway-offline", hop: "gateway", readsRegistryV2: true },
    { status: 403, reason: "gateway-offline", hop: "gateway", readsRegistryV2: false },
  ]) {
    await assertRefusalCapability(status, reason, hop, readsRegistryV2);
  }
});

async function assertRefusalCapability(status: number, reason: string, hop: string, readsRegistryV2: boolean): Promise<void> {
  const server = createServer(socket => {
    socket.once("data", () => socket.end(`HTTP/1.1 ${status} Refused\r\n${MODEL_RELAY_REFUSAL_HEADER}: ${reason}\r\n${MODEL_RELAY_REGISTRY_V2_HEADER}: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const result = await probeRelayStream({ relayUrl: `ws://127.0.0.1:${portOf(server)}`, secret: FLEET_SECRET,
      balancer: "claude", clock: new StepClock(), waitMs: WAIT_MS });
    assert.deepEqual(result, { reachable: false, hop, detail: `${reason} (${status})`, readsRegistryV2 });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

/** A relay address that takes the connection and never answers the upgrade. */
async function startSilentRelay(): Promise<Readonly<{ url: string; sockets: Socket[]; close(): Promise<void> }>> {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => undefined);
    // Reads and drops the upgrade request, so the client's close reaches this side as an end.
    socket.resume();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `ws://127.0.0.1:${String(portOf(server))}`,
    sockets,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

void test("a relay that never answers is given up on within the spawn's remaining budget, timer cleared and socket destroyed", options, async () => {
  const paths = scratch();
  const silent = await startSilentRelay();
  const probeClock = new StepClock();
  try {
    const gateway = gatewayFor(paths, probeClock, {
      mode: "client",
      relayUrl: silent.url,
      clientKeyPath: paths.keyPath,
      claude: { port: await freePort(), caCertPath: paths.caPath },
      codex: { port: await freePort() },
    }, FLEET_SECRET);
    let outcome: LaunchRouteOutcome | undefined;
    const launch = (launchArgsWith(table, gateway, "claude", "w1:p1", 750, gateway.route) as Promise<LaunchRouteOutcome>).then((settled) => {
      outcome = settled;
    });
    await until(() => silent.sockets.length === 1);
    probeClock.advance(749);
    assert.equal(outcome, undefined, "the probe waits out the budget it was given");
    const relaySide = silent.sockets[0]!;
    const closed = relaySide.destroyed ? Promise.resolve() : once(relaySide, "close");
    probeClock.advance(1);
    await launch;
    assertRefused(outcome!);
    await closed;
    assert.equal(probeClock.pending(), 0, "the probe's timers are cleared");
    assert.deepEqual(settingsFiles(paths), []);
  } finally {
    await silent.close();
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test("gateway health reports each configured balancer independently", options, async () => {
  const fleet = await startClientFleet(false);
  try {
    assert.deepEqual(await fleet.gateway.sampleHealth(), {
      claude: { reachable: true, ageMs: 0 }, codex: { reachable: false, ageMs: 0 },
    });
    await fleet.harness.close();
    assert.deepEqual(await fleet.gateway.sampleHealth(), {
      claude: { reachable: false, ageMs: 0 }, codex: { reachable: false, ageMs: 0 },
    });
  } finally {
    await fleet.close();
  }
});

/** A balancer port that answers its first request with `reply`, or closes when `reply` is empty. */
async function startReplyingPort(reply: string): Promise<Readonly<{ port: number; close(): Promise<void> }>> {
  const server = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", () => socket.end(reply));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { port: portOf(server), close: async () => await new Promise<void>((resolve) => server.close(() => resolve())) };
}

void test("ModelGateway publishes Claude and Codex health while the Gemini catalog is pending", options, async context => {
  const paths = scratch();
  const claude = await startReplyingPort("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
  const codex = await startReplyingPort("HTTP/1.1 401 Unauthorized\r\n\r\n");
  const events = new EventEmitter();
  let holdCatalog = false;
  let finishCatalog: (() => void) | undefined;
  const gemini = createHttpServer((request, response) => {
    if (request.headers.authorization === undefined) {
      response.writeHead(401).end();
      return;
    }
    if (!holdCatalog) {
      response.end('{"models":[{"name":"models/gemini-4-neon"}]}');
      return;
    }
    finishCatalog = () => { response.end('{"models":[{"name":"models/gemini-4-neon"}]}'); };
    events.emit("catalog request");
  }).listen(0, "127.0.0.1");
  await once(gemini, "listening");
  const gateway = gatewayFor(paths, new StepClock(), {
    mode: "gateway", relayUrl: "ws://127.0.0.1:1", clientKeyPath: paths.keyPath,
    claude: { port: claude.port, caCertPath: paths.caPath }, codex: { port: codex.port },
    gemini: { port: portOf(gemini) },
  }, GATEWAY_SECRET);
  context.after(() => gateway.stop());
  assert.deepEqual(await gateway.probe("gemini", WAIT_MS),
    { reachable: false, hop: "balancer", detail: "Gemini ingress unavailable" });
  await (await gateway.start()).geminiReady;
  holdCatalog = true;
  const catalog = once(events, "catalog request", { signal: context.signal });
  const published = once(events, "legacy health published", { signal: context.signal });
  const readings: Awaited<ReturnType<ModelGateway["sampleHealth"]>> = {};
  const sample = gateway.sampleHealth(undefined, reading => {
    Object.assign(readings, reading);
    if (readings.claude !== undefined && readings.codex !== undefined) events.emit("legacy health published");
  });
  try {
    await Promise.all([catalog, published]);
    const legacy = { claude: { reachable: true, ageMs: 0 }, codex: { reachable: true, ageMs: 0 } };
    assert.deepEqual(readings, legacy);
    assert.ok(finishCatalog);
    finishCatalog();
    assert.deepEqual(await sample, { ...legacy, gemini: { reachable: true, ageMs: 0 } });
  } finally {
    gemini.closeAllConnections();
    await Promise.all([
      claude.close(), codex.close(), sample,
      new Promise<void>(resolve => gemini.close(() => resolve())),
    ]);
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test("a balancer is up only when it answers with an HTTP status below 500, keyless auth refusals included", options, async () => {
  for (const { balancer, reply, reachable } of [
    { balancer: "claude", reply: "HTTP/1.1 407 Proxy Authentication Required\r\n\r\n", reachable: true },
    { balancer: "codex", reply: "HTTP/1.1 401 Unauthorized\r\n\r\n", reachable: true },
    { balancer: "claude", reply: "HTTP/1.1 502 Bad Gateway\r\n\r\n", reachable: false },
    { balancer: "codex", reply: "", reachable: false },
  ] as const) {
    const server = await startReplyingPort(reply);
    const clock = new StepClock();
    try {
      const reach = await probeBalancerPort(balancer, server.port, clock, WAIT_MS);
      assert.equal(reach.reachable, reachable, `${balancer} answering ${JSON.stringify(reply)}`);
      assert.equal(clock.pending(), 0, "the probe clears its timer");
    } finally {
      await server.close();
    }
  }
});

void test("Gemini requires keyless 401 and separates catalog readiness failures across both paths", options, async () => {
  const paths = scratch();
  const canary = randomBytes(32).toString("base64url");
  writeFileSync(paths.keyPath, canary);
  const harness = await startRelay(2, undefined, ["gemini"]);
  let keylessStatus = 401;
  let status = 200;
  let body = '{"models":[]}';
  let catalogOnly = true;
  const server = createHttpServer((request, response) => {
    catalogOnly &&= request.method === "GET" && (request.url === "/v1beta/models" || request.url === "/muse-code/models");
    const key = request.headers["x-goog-api-key"] ?? request.headers.authorization?.replace(/^Bearer /u, "");
    response.writeHead(key === undefined ? keylessStatus : key === canary ? status : 403);
    response.end(body);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const common = { relayUrl: harness.relayUrl, clientKeyPath: paths.keyPath };
  const gateway = gatewayFor(paths, harness.clock, { ...common, mode: "gateway", gemini: { port: portOf(server) } }, GATEWAY_SECRET);
  const configPath = join(paths.root, "config.toml");
  writeFileSync(configPath, "[session]\nresume_agents_on_restore = false\n");
  const restoreGate = new HerdrRestoreGate(generation => generation === 1 ? {
    configPath, executable: process.execPath, installConfigDirectory: paths.root,
  } : undefined, (path) => Promise.resolve({ path }), () => Promise.resolve(true));
  const diagnostics: string[] = [];
  const member = new ModelGateway({ config: { ...common, mode: "client", gemini: { port: await freePort() } },
    secret: FLEET_SECRET, nodeId: "probe-node", stateRoot: join(paths.root, "member-state"), clock: harness.clock,
    geminiRestoreGate: restoreGate, onDiagnostic: message => { diagnostics.push(message); } });
  member.daemonGenerationChanged(1);
  assert.equal(await restoreGate.verify(), undefined);
  try {
    await (await member.start()).geminiReady;
    assert.match(JSON.stringify(await launchArgsWith(table, member, "gemini", "w1:p1", WAIT_MS, member.route, undefined, undefined, undefined, undefined, true, true)),
      // Test contract corrected because: a person reads one sentence, and the hop's own words go to the diagnostics.
      /Model gateway unreachable\./u);
    assert.match(diagnostics.join("\n"), /gateway-offline/u);
    await (await gateway.start()).geminiReady;
    const baseUrl = gateway.route.geminiBaseUrl;
    assert.ok(baseUrl);
    const port = new URL(baseUrl).port;
    assert.notEqual(port, String(portOf(server)));
    assert.equal(readFileSync(join(paths.root, "state", "gemini-ingress-port"), "utf8").trim(), port);
    body = '{"models":[{"name":"models/gemini-4-neon"}]}';
    const catalog = await fetch(baseUrl + "/v1beta/models");
    assert.equal(catalog.status, 200);
    assert.equal(await catalog.text(), body);
    await until(() => harness.relay.counts().idlePool === 2);
    // Test contract corrected because: CAI-7316 places a managed Gemini start on the gateway its machine serves.
    assert.equal(launchRoutesWith(table, member, true).gemini?.label, "Gemini gateway");
    for (const attempt of [
      { keylessStatus: 200, status: 200, body: '{"models":[{"name":"models/gemini-4-neon"}]}', detail: /HTTP 200|balancer-unreachable/u },
      { keylessStatus: 401, status: 401, body: canary, detail: /Gemini client key rejected/u },
      { keylessStatus: 401, status: 200, body: '{"models":[]}', detail: /Gemini has no upstream credential/u },
      { keylessStatus: 401, status: 200, body: '{"models":[{"name":"models/local/gemini-4-neon"}]}', detail: /Gemini has no upstream credential/u },
      { keylessStatus: 401, status: 200, body: canary, detail: /invalid Gemini model catalog/u },
      { keylessStatus: 401, status: 200, body: '{"models":[{"name":"models/gemini-4-neon"}]}', detail: undefined },
    ]) {
      ({ keylessStatus, status, body } = attempt);
      for (const instance of [gateway, member]) {
        const reading = await instance.probe("gemini", WAIT_MS);
        assert.equal(JSON.stringify(reading).includes(canary), false);
        assert.equal(reading.reachable, attempt.detail === undefined);
        if (reading.reachable) assert.deepEqual(reading.models, ["gemini-4-neon"]);
        else if (attempt.detail !== undefined) assert.match(reading.detail, attempt.detail);
        if (body === '{"models":[]}') {
          assert.equal((await instance.probe("gemini", WAIT_MS, true)).reachable, true, "a paid Codex start needs no Gemini model");
        }
      }
    }
    for (const attempt of [
      { keylessStatus: 200, status: 200, body: '{"data":[{"id":"muse-spark-1.1"}]}', detail: /HTTP 200|balancer-unreachable/u },
      { keylessStatus: 401, status: 401, body: canary, detail: /Muse client key rejected/u },
      { keylessStatus: 401, status: 200, body: '{"data":[{"id":"gemini-4-neon"}]}', detail: /Muse has no upstream credential/u },
      { keylessStatus: 401, status: 200, body: canary, detail: /invalid Muse model catalog/u },
      { keylessStatus: 401, status: 200, body: '{"data":[{"name":"muse-spark-1.1"}]}', detail: /invalid Muse model catalog/u },
      { keylessStatus: 401, status: 200, body: '{"data":[{"id":"muse-spark-1.1"},{"id":"gemini-4-neon"}]}', detail: undefined },
    ]) {
      ({ keylessStatus, status, body } = attempt);
      for (const instance of [gateway, member]) {
        const reading = await instance.probe("muse", WAIT_MS);
        if (reading.reachable) assert.deepEqual(reading.models, ["muse-spark-1.1"]);
        assert.equal(JSON.stringify(reading).includes(canary), false);
        assert.equal(reading.reachable, attempt.detail === undefined);
        if (!reading.reachable && attempt.detail !== undefined) assert.match(reading.detail, attempt.detail);
      }
    }
    body = '{"models":[{"name":"models/gemini-4-neon"}]}';
    assert.equal(catalogOnly, true);
    assert.deepEqual(await member.sampleHealth(), { gemini: { reachable: true, ageMs: 0 } });
    member.daemonGenerationChanged(2);
    assert.deepEqual(launchRoutesWith(table, member).gemini, { route: "none" });
    assert.equal(launchRoutesWith(table, member, true).gemini?.label, "Own login");
  } finally {
    await member.stop();
    await gateway.stop();
    await harness.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test("Claude and Codex readiness resolves while Gemini ingress startup is pending", options, async context => {
  const opening = Promise.withResolvers<void>();
  let geminiSettled = false;
  let coreReady = false;
  let starting!: ReturnType<ModelGateway["start"]>;
  const fleet = await startFleetOnFreePorts(async (candidate) => {
    const entered = Promise.withResolvers<void>();
    const openIngress = candidate.gateway.route.startGeminiIngress.bind(candidate.gateway.route);
    context.mock.method(candidate.gateway.route, "startGeminiIngress", async (signal?: AbortSignal) => {
      entered.resolve();
      await opening.promise;
      await openIngress(signal);
      geminiSettled = true;
    });
    starting = candidate.gateway.start().then(started => {
      coreReady = true;
      return started;
    });
    // A start that fails, or gives up on Gemini, never calls the ingress, so its end has to end this wait too.
    await Promise.race([entered.promise, starting.then(({ geminiReady }) => geminiReady).then(() =>
      assert.fail(`startup ended before the Gemini ingress: ${candidate.diagnostics.join("; ")}`))]);
  });
  try {
    assert.equal(coreReady, true);
    const { geminiReady } = await starting;
    assert.equal((await fleet.gateway.sampleHealth(["claude", "codex"])).claude?.reachable, true);
    assert.equal((await fleet.gateway.sampleHealth(["codex"])).codex?.reachable, true);
    assert.equal(geminiSettled, false);
    opening.resolve();
    await geminiReady;
    assert.equal(geminiSettled, true);
  } finally {
    opening.resolve();
    await fleet.gateway.stop();
    await fleet.close();
  }
});

void test("gateway startup retries Gemini ingress independently and cancels its backoff on stop or abort", options, async context => {
  const paths = scratch();
  const claude = await startReplyingPort("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
  const codex = await startReplyingPort("HTTP/1.1 401 Unauthorized\r\n\r\n");
  const relay = await startRelay();
  context.after(async () => {
    await Promise.all([claude.close(), codex.close(), relay.close()]);
    rmSync(paths.root, { recursive: true, force: true });
  });
  for (const outcome of ["recover", "exhaust", "stop", "abort"] as const) {
    const clock = new StepClock();
    const stateRoot = join(paths.root, outcome);
    const obstructed = join(stateRoot, "gemini-ingress-port");
    mkdirSync(obstructed, { recursive: true });
    const delays: number[] = [];
    const pending = new Set<unknown>();
    const entered = new EventEmitter();
    const schedule = clock.setTimeout.bind(clock);
    let awaitingRetry = false;
    const logTimer = context.mock.method(clock, "setTimeout", (callback: () => void, delay: number) => {
      const timer = schedule(callback, delay);
      // Test contract corrected because: count only Gemini ingress retry timers, not the pool's 1 s timer.
      if (awaitingRetry && delay >= 250 && delay <= 1_000) {
        awaitingRetry = false;
        delays.push(delay);
        pending.add(timer);
        entered.emit("backoff");
      }
      return timer;
    });
    const clear = clock.clearTimeout.bind(clock);
    context.mock.method(clock, "clearTimeout", (timer: unknown) => { pending.delete(timer); clear(timer); });
    const gateway = new ModelGateway({ config: { mode: "gateway", relayUrl: relay.relayUrl,
      clientKeyPath: paths.keyPath, claude: { port: claude.port, caCertPath: paths.caPath },
      codex: { port: codex.port }, gemini: { port: claude.port } },
      secret: GATEWAY_SECRET, nodeId: "gateway-node", stateRoot, clock, onDiagnostic: () => undefined });
    const signal = new AbortController();
    const open = gateway.route.startGeminiIngress.bind(gateway.route);
    const attempts = context.mock.method(gateway.route, "startGeminiIngress", async (abort?: AbortSignal) => {
      try { await open(abort); }
      finally { awaitingRetry = gateway.route.geminiBaseUrl === undefined && !signal.signal.aborted; }
    });
    try {
      const { geminiReady } = await gateway.start(signal.signal);
      void geminiReady.finally(() => { awaitingRetry = false; });
      await Promise.race([once(entered, "backoff"), geminiReady.then(() => assert.fail("startup ended without a retry"))]);
      assert.equal(attempts.mock.callCount(), 1);
      assert.equal(gateway.route.geminiBaseUrl, undefined);
      assert.deepEqual(await gateway.sampleHealth(["claude", "codex"]), {
        claude: { reachable: true, ageMs: 0 }, codex: { reachable: true, ageMs: 0 },
      });
      assert.deepEqual(delays, [250]);
      if (outcome === "recover") {
        rmSync(obstructed, { recursive: true });
        clock.advance(249);
        assert.equal(attempts.mock.callCount(), 1);
        clock.advance(1);
        await geminiReady;
        assert.equal(attempts.mock.callCount(), 2);
        assert.ok(gateway.route.geminiBaseUrl);
        assert.equal(readFileSync(obstructed, "utf8").trim(), new URL(gateway.route.geminiBaseUrl).port);
      } else if (outcome === "exhaust") {
        for (const delay of [250, 500]) {
          const next = once(entered, "backoff");
          clock.advance(delay);
          await Promise.race([next, geminiReady.then(() => assert.fail("startup ended before the last retry"))]);
        }
        const overflow = once(entered, "backoff").then(() => assert.fail("startup exceeded its retry limit"));
        clock.advance(1_000);
        await Promise.race([overflow, geminiReady]);
        assert.deepEqual(delays, [250, 500, 1_000]);
        assert.equal(attempts.mock.callCount(), 4);
        assert.equal(gateway.route.geminiBaseUrl, undefined);
      } else {
        if (outcome === "stop") await gateway.stop();
        else signal.abort();
        await Promise.resolve();
        assert.equal(pending.size, 0, "cancelled instead of keeping the retry timer");
        await geminiReady;
        clock.advance(250);
        assert.equal(attempts.mock.callCount(), 1);
        assert.equal(gateway.route.geminiBaseUrl, undefined);
      }
    } finally {
      signal.abort();
      await gateway.stop();
      logTimer.mock.restore();
    }
  }
});

void test("Gemini spawn reports that the gateway needs reinstall when the pool has no Gemini port", options, async () => {
  const paths = scratch();
  const harness = await startRelay(2, undefined, ["gemini"]);
  const member = gatewayFor(paths, harness.clock, { mode: "client", relayUrl: harness.relayUrl,
    clientKeyPath: paths.keyPath, gemini: { port: await freePort() } }, FLEET_SECRET, undefined,
    { report: () => undefined, verify: () => Promise.resolve(undefined) } as unknown as HerdrRestoreGate);
  const pool = new GatewayStreamPool({ relayUrl: harness.relayUrl, secret: GATEWAY_SECRET, ports: {}, clock: harness.clock });
  try {
    pool.start();
    await until(() => harness.relay.counts().idlePool === 2);
    // Test contract corrected because: the local port is checked before the probe.
    await member.route.startGeminiIngress();
    assert.deepEqual(await launchArgsWith(table, member, "gemini", "w1:p1", WAIT_MS, member.route, undefined, undefined, undefined, undefined, true, true),
      { accepted: false, code: "gateway-unreachable", gatewayFailure: "configuration", geminiGateway: true,
        reason: "Gateway lacks gemini; rerun the gateway install with gemini.",
        startCause: "Gateway lacks gemini; rerun the gateway install with gemini." });
  } finally {
    await pool.stop();
    await harness.close();
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test("on the gateway machine a spawn refuses when the balancer port accepts TCP but never answers", options, async () => {
  const paths = scratch();
  const silent = await startSilentRelay();
  const probeClock = new StepClock();
  try {
    const gateway = gatewayFor(paths, probeClock, {
      mode: "gateway",
      relayUrl: silent.url,
      clientKeyPath: paths.keyPath,
      claude: { port: Number(new URL(silent.url).port), caCertPath: paths.caPath },
      codex: { port: await freePort() },
    }, GATEWAY_SECRET);
    let outcome: LaunchRouteOutcome | undefined;
    const launch = (launchArgsWith(table, gateway, "claude", "w1:p1", 750, gateway.route) as Promise<LaunchRouteOutcome>).then((settled) => {
      outcome = settled;
    });
    await until(() => silent.sockets.length === 1);
    probeClock.advance(749);
    assert.equal(outcome, undefined, "an accepted connection alone does not admit the spawn");
    probeClock.advance(1);
    await launch;
    assertRefused(outcome!);
    assert.equal(probeClock.pending(), 0, "the probe's timers are cleared");
    assert.deepEqual(settingsFiles(paths), []);
  } finally {
    await silent.close();
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test("the gateway pool answers inside the relay's open deadline: silence is refused, a slow reply is admitted", options, async (context) => {
  const harness = await startRelay(2);
  const silent = await startSilentRelay();
  let held: Socket | undefined;
  const slow = await startBalancer((socket) => {
    if (held === undefined) held = socket;
    else echo(socket);
  });
  // The relay, the pool and the stream share wall time in production, so they step one clock here.
  const clock = harness.clock;
  const pool = new GatewayStreamPool({
    relayUrl: harness.relayUrl, secret: GATEWAY_SECRET, ports: { claude: Number(new URL(silent.url).port), codex: slow.port }, clock,
  });
  pool.start();
  const streamProbe = (balancer: "claude" | "codex") => probeRelayStream({ relayUrl: harness.relayUrl, secret: FLEET_SECRET, balancer, clock, waitMs: WAIT_MS });
  try {
    await until(() => harness.relay.counts().idlePool === 2);
    let refused: Awaited<ReturnType<typeof streamProbe>> | undefined;
    void streamProbe("claude").then((reach) => { refused = reach; });
    await until(() => silent.sockets.length === 1);
    clock.advance(DEFAULT_RELAY_TIMINGS.openDeadlineMilliseconds - 1);
    // Aborts at the hang ceiling, so a probe the relay outlives still runs the cleanup below.
    await until(() => refused !== undefined, context.signal);
    assert.deepEqual(refused, { reachable: false, hop: "balancer", detail: "balancer-unreachable (502)", readsRegistryV2: true });

    await until(() => harness.relay.counts().idlePool >= 2);
    const admitted = streamProbe("codex");
    await until(() => held !== undefined);
    clock.advance(POOL_BALANCER_PROBE_MILLISECONDS - 1);
    held!.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
    assert.deepEqual(await admitted, { reachable: true, readsRegistryV2: true });
  } finally {
    await pool.stop();
    await slow.close();
    await silent.close();
    await harness.close();
  }
});

void test("an own-login Gemini start never probes the gateway that serves Gemini", async () => {
  const gateway = {
    route: { covers: () => true },
    probe: () => assert.fail("an own-login start probed the gateway"),
  } as unknown as Parameters<typeof launchArgsWith>[1];
  const files = new ClaudeSettingsFiles({ routeDirectory: tmpdir() });
  const outcome = await launchArgsWith(table, gateway, "gemini", "w1:p1", WAIT_MS, files);
  assert.equal(outcome.accepted && outcome.childEnv, undefined);
});
