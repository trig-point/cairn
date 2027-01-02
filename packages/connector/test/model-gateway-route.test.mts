import { GEMINI_GATEWAY_REFUSALS } from "@cairn/contract/fleet";
import assert from "node:assert/strict";
import { PaidPaneReader } from "../src/model-gateway/paid-panes.ts";
import { recordedPaidKey, paidConversationsPath, writePaidHook } from "../src/paid-conversations.ts";
import { Worker } from "node:worker_threads";
import { writeCodexDefault } from "../src/model-gateway/codex-default.ts";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { createConnection, createServer, Server, type AddressInfo, type Socket } from "node:net";
import fs, { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import type { RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";
import { LaunchRouteTable } from "../src/launch-routes.ts";
import { readClientKey } from "../src/model-gateway/client-key.ts";
import { launchArgsWith, SubscriptionRoute as GatewayLaunchRoute } from "./support/subscription-launch.mts";
import { launchArgsWith as launchArgsBilling, launchRoutesWith, PAID_ROUTE_REFUSAL, ModelGateway, dropClaudePortWithoutClaude, dropCodexDefaultWithoutGateway } from "../src/model-gateway/index.ts";
import { fleetModeRecordPath } from "../src/fleet-mode-record.ts";
import { agyProblem } from "../src/gemini-launch-env.ts";
import { GEMINI_BODY_LIMIT } from "../src/model-gateway/gemini-ingress.ts";
import { openLaneIngress } from "../src/model-gateway/lane-ingress.ts";
import { RELAY_HANDSHAKE_MILLISECONDS } from "../src/model-gateway/bridge.ts";
import { GatewayStreamPool } from "../src/model-gateway/gateway-pool.ts";
import { HerdrRestoreGate } from "../src/model-gateway/herdr-restore-gate.ts";
import { openReviewClaudeRoute, openReviewCodexRoute, openReviewGeminiRoute } from "../src/model-gateway/launch-route.ts";
import { ClaudeSettingsFiles } from "../src/model-gateway/claude-settings-files.ts";
import { powershellPrivacy } from "../src/model-gateway/windows-privacy.ts";
import type { WindowsPrivacy } from "../src/model-gateway/windows-privacy.ts";
import { answering } from "./support/answering-balancer.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { echo, FLEET_SECRET, freePort, GATEWAY_SECRET, startBalancer, startRelay, StepClock, until } from "./support/relay-harness.mts";

const KEY = "clk-gateway-key-0123456789";
const posixOnly = { skip: process.platform === "win32" ? "POSIX owner and mode checks" : false };

type Scratch = Readonly<{ root: string; keyPath: string; caPath: string; routeDirectory: string; settingsPath: string; files: ClaudeSettingsFiles }>;

function scratch(context?: TestContext): Scratch {
  const root = mkdtempSync(join(tmpdir(), "cairn-gateway-route-"));
  context?.after(() => rmSync(root, { recursive: true, force: true }));
  const keyPath = join(root, "gateway-client-key");
  writeFileSync(keyPath, `${KEY}\n`, { mode: 0o600 });
  const caPath = join(root, "teamclaude-ca.pem");
  writeFileSync(caPath, "-----BEGIN CERTIFICATE-----\n", { mode: 0o644 });
  const settingsPath = join(root, "routes.json");
  writeFileSync(settingsPath, "{}");
  const files = new ClaudeSettingsFiles({ routeDirectory: join(root, "state", "claude-settings"),
    ...(process.platform === "win32" ? { windowsPrivacy: powershellPrivacy() } : {}) });
  return { root, keyPath, caPath, routeDirectory: join(root, "state", "gateway-routes"), settingsPath, files };
}

function routeFor(
  paths: Scratch,
  ports: Readonly<{ claude?: number; codex?: number }> = { claude: 18456, codex: 18455 },
  readKey?: ConstructorParameters<typeof GatewayLaunchRoute>[0]["readKey"],
  now?: () => number,
): GatewayLaunchRoute {
  return new GatewayLaunchRoute({
    ...(readKey === undefined ? {} : { readKey }),
    ...(now === undefined ? {} : { now }),
    ports,
    claudeHome: paths.root,
    clientKeyPath: paths.keyPath,
    claudeCaCertPath: paths.caPath,
    routeDirectory: paths.routeDirectory,
  });
}

void test("Windows Claude launch settings use a private file instead of inline JSON", async (context) => {
  const paths = scratch(context);
  writeFileSync(join(paths.root, "settings.json"), JSON.stringify({ tui: "fullscreen" }));
  const outcome = await launchArgsWith(new LaunchRouteTable(undefined), undefined, "claude", "w1:p2", 1000, paths.files, paths.root);
  const flags = flagsOf(outcome);
  assert.equal(flags[0], "--settings");
  assert.equal(flags[1]?.startsWith("{"), false);
  const settingsPath = flags[1];
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), { tui: "default" });
  assert.equal(process.platform === "win32" ? await powershellPrivacy().fileIsPrivate(settingsPath) : statSync(settingsPath).mode & 0o777, process.platform === "win32" ? true : 0o600);
  if (outcome.accepted) outcome.release?.();
  assert.equal(existsSync(settingsPath), false);
});

function agentIn(paneId: string, agent: string | null = "claude"): RawAgentSnapshot {
  return { terminal_id: `terminal-${paneId}`, agent_status: "idle", agent_session: null, pane_id: paneId, workspace_id: "w1",
    ...(agent === null ? {} : { agent }) } as unknown as RawAgentSnapshot;
}

function flagsOf(outcome: Awaited<ReturnType<GatewayLaunchRoute["launchArgs"]>>): readonly string[] {
  if (!outcome.accepted) throw new Error(`refused: ${outcome.reason}`);
  return outcome.flags;
}

void test("a local Codex review route opens only once the gateway accepts the key on its configured port", posixOnly, async context => {
  const paths = scratch(context);
  const heads: string[] = [];
  let status = "200 OK";
  const gateway = createServer(socket => socket.on("error", () => undefined).once("data", head => {
    heads.push(head.toString("latin1"));
    if (status !== "") socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\n\r\n`);
  }));
  context.after(() => gateway.close());
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const port = (gateway.address() as AddressInfo).port;
  const connector = { paths: { stateRoot: join(paths.root, "state") },
    modelGateway: { mode: "gateway" as const, relayUrl: "wss://127.0.0.1", clientKeyPath: paths.keyPath, codex: { port } } };

  const opened = await openReviewCodexRoute(connector);
  assert.ok("route" in opened);
  assert.match(heads[0]!, /^GET \/v1\/models [\s\S]*authorization: Bearer clk-gateway-key/iu);
  assert.doesNotMatch(JSON.stringify(opened.route), new RegExp(KEY, "u"));
  assert.equal(existsSync(connector.paths.stateRoot), false);
  const lane = Number(/127\.0\.0\.1:(\d+)/u.exec(opened.route.flags.join(" "))![1]);
  const held = createConnection(lane, "127.0.0.1");
  context.after(() => held.destroy());
  // A connection the listener hasn't accepted yet is reset rather than closed; release ends it either way.
  const ended = new Promise((resolve) => held.on("error", () => undefined).once("close", resolve));
  try { await once(held, "connect"); }
  finally { opened.release(); }
  await ended;
  await assert.rejects(once(createConnection(lane, "127.0.0.1"), "connect"), { code: "ECONNREFUSED" });

  const refusal = async (options?: Parameters<typeof openReviewCodexRoute>[1], target = connector) => {
    const route = await openReviewCodexRoute(target, options);
    return "refusal" in route ? route.refusal : "opened";
  };
  status = "401 Unauthorized";
  assert.equal(await refusal(), "The Codex gateway refused this machine's key");
  status = "502 Bad Gateway";
  assert.equal(await refusal(), "The Codex gateway gave no usable answer on its configured port");
  status = "";
  assert.equal(await refusal({ timeoutMs: 1 }), "The Codex gateway gave no usable answer on its configured port");
  assert.equal(await refusal({ signal: AbortSignal.abort() }), "The round stopped before the Codex gateway answered");
  const before = heads.length;
  assert.deepEqual(await openReviewCodexRoute({ paths: connector.paths }), { refusal: "This machine's config has no Codex gateway route" });
  rmSync(paths.keyPath);
  assert.deepEqual(await openReviewCodexRoute(connector), { refusal: "The pool route is unusable: gateway-key-missing" });
  assert.equal(heads.length, before);
});

void test("a local Gemini review route needs a config, a safe key file and an accepted key, and closes its listener", posixOnly, async context => {
  const paths = scratch(context);
  const heads: string[] = [];
  let status = "200 OK";
  const gateway = createServer(socket => socket.on("error", () => undefined).once("data", head => {
    heads.push(head.toString("latin1"));
    socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\n\r\n`);
  }));
  context.after(() => gateway.close());
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const connector = { paths: { stateRoot: join(paths.root, "state") }, modelGateway: { mode: "gateway" as const, relayUrl: "wss://127.0.0.1",
    clientKeyPath: paths.keyPath, gemini: { port: (gateway.address() as AddressInfo).port } } };

  const opened = await openReviewGeminiRoute(connector);
  assert.ok("env" in opened, JSON.stringify(opened));
  assert.match(heads[0]!, /^GET \/v1beta\/models [\s\S]*authorization: Bearer clk-gateway-key/iu);
  assert.doesNotMatch(JSON.stringify(opened.env), new RegExp(KEY, "u"));
  const lane = Number(new URL(opened.env.GOOGLE_GEMINI_BASE_URL!).port);
  opened.release();
  await assert.rejects(once(createConnection(lane, "127.0.0.1"), "connect"), { code: "ECONNREFUSED" });

  status = "401 Unauthorized";
  assert.deepEqual(await openReviewGeminiRoute(connector), { refusal: "The Gemini gateway refused this machine's key" });
  const before = heads.length;
  assert.deepEqual(await openReviewGeminiRoute({ paths: connector.paths }), { refusal: "This machine's config has no Gemini gateway route" });
  chmodSync(paths.keyPath, 0o644);
  assert.deepEqual(await openReviewGeminiRoute(connector), { refusal: "The pool route is unusable: gateway-key-unsafe" });
  assert.equal(heads.length, before);
});

void test("a Claude review route is opened only through an accepted tunnel, and released closes its port", posixOnly, async context => {
  const paths = scratch(context);
  const heads: string[] = [];
  let status = "200 Connection Established";
  const gateway = createServer(socket => socket.on("error", () => undefined).once("data", head => {
    heads.push(head.toString("latin1"));
    if (status !== "") socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
  }));
  context.after(() => gateway.close());
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const port = (gateway.address() as AddressInfo).port;
  const connector = { paths: { stateRoot: join(paths.root, "state") },
    modelGateway: { mode: "client" as const, relayUrl: "wss://127.0.0.1", clientKeyPath: paths.keyPath, claude: { port, caCertPath: paths.caPath } } };

  const opened = await openReviewClaudeRoute(connector);
  assert.ok("env" in opened);
  assert.match(heads[0]!, /^CONNECT api\.anthropic\.com:443 [\s\S]*Proxy-Authorization: Bearer clk-gateway-key/u);
  assert.doesNotMatch(JSON.stringify(opened.env), new RegExp(KEY, "u"));
  assert.equal(existsSync(connector.paths.stateRoot), false);
  const lane = Number(new URL(opened.env.HTTPS_PROXY!).port);
  opened.release();
  await assert.rejects(once(createConnection(lane, "127.0.0.1"), "connect"), { code: "ECONNREFUSED" });

  const refusal = async (options?: Parameters<typeof openReviewClaudeRoute>[1], target = connector) => {
    const route = await openReviewClaudeRoute(target, options);
    return "refusal" in route ? route.refusal : "opened";
  };
  status = "407 Proxy Authentication Required";
  assert.equal(await refusal(), "The gateway answered HTTP 407");
  status = "502 Bad Gateway";
  assert.equal(await refusal(), "The gateway answered HTTP 502");
  assert.equal(await refusal({ signal: AbortSignal.abort() }), "The round stopped before the gateway answered");
  status = "";
  assert.equal(await refusal({ timeoutMs: 1 }), "The gateway gave no answer in time");
  const unreachable = { ...connector, modelGateway: { ...connector.modelGateway, claude: { port: await freePort(), caCertPath: paths.caPath } } };
  assert.equal(await refusal({}, unreachable), "This machine's gateway listener is not reachable");
  const before = heads.length;
  assert.deepEqual(await openReviewClaudeRoute({ paths: connector.paths }), { refusal: "This machine's config has no Claude gateway route" });
  rmSync(paths.keyPath);
  assert.deepEqual(await openReviewClaudeRoute(connector), { refusal: "The pool route is unusable: gateway-key-missing" });
  assert.equal(heads.length, before);
});

void test("on Windows a Codex review route sends the key only after judging its file private", async context => {
  const paths = scratch(context);
  const heads: string[] = [];
  let status = "200 OK";
  const gateway = createServer(socket => socket.on("error", () => undefined).once("data", head => {
    heads.push(head.toString("latin1"));
    socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\n\r\n`);
  }));
  context.after(() => gateway.close());
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const connector = { paths: { stateRoot: join(paths.root, "state") }, modelGateway: { mode: "gateway" as const, relayUrl: "wss://127.0.0.1",
    clientKeyPath: paths.keyPath, codex: { port: (gateway.address() as AddressInfo).port } } };
  const calls: PrivacyCalls = { files: [], directories: [] };
  const open = (file: boolean) => openReviewCodexRoute(connector,
    { platform: "win32", windowsPrivacy: fakePrivacy({ file, directory: true }, calls) });

  const opened = await open(true);
  assert.ok("route" in opened, JSON.stringify(opened));
  opened.release();
  assert.match(heads[0]!, /authorization: Bearer clk-gateway-key/iu);
  assert.deepEqual(calls.files, [paths.keyPath]);
  status = "401 Unauthorized";
  assert.deepEqual(await open(true), { refusal: "The Codex gateway refused this machine's key" });
  const before = heads.length;
  assert.deepEqual(await open(false), { refusal: "The pool route is unusable: gateway-key-unsafe" });
  assert.equal(heads.length, before);
});

void test("on Windows a Gemini review route reads the key only after judging its file private", async context => {
  const paths = scratch(context);
  const heads: string[] = [];
  const gateway = createServer(socket => socket.on("error", () => undefined).once("data", head => {
    heads.push(head.toString("latin1"));
    socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
  }));
  context.after(() => gateway.close());
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const connector = { paths: { stateRoot: join(paths.root, "state") }, modelGateway: { mode: "gateway" as const, relayUrl: "wss://127.0.0.1",
    clientKeyPath: paths.keyPath, gemini: { port: (gateway.address() as AddressInfo).port } } };
  const calls: PrivacyCalls = { files: [], directories: [] };
  const open = (file: boolean) => openReviewGeminiRoute(connector,
    { platform: "win32", windowsPrivacy: fakePrivacy({ file, directory: true }, calls) });
  const reads = context.mock.method(fs, "readSync");
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await open(false), { refusal: "The pool route is unusable: gateway-key-unsafe" });
    assert.equal(reads.mock.callCount(), 0);
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual([heads.length, calls.files], [0, [paths.keyPath]]);
  const opened = await open(true);
  assert.ok("env" in opened, JSON.stringify(opened));
  opened.release();
  assert.match(heads[0]!, /authorization: Bearer clk-gateway-key/iu);
});

void test("on Windows a Claude review route judges the key file once, then opens only when the pool answers", async context => {
  const paths = scratch(context);
  const heads: string[] = [];
  let status = "200 Connection Established";
  const gateway = createServer(socket => socket.on("error", () => undefined).once("data", head => {
    heads.push(head.toString("latin1"));
    socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
  }));
  context.after(() => gateway.close());
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const connector = { paths: { stateRoot: join(paths.root, "state") }, modelGateway: { mode: "client" as const, relayUrl: "wss://127.0.0.1",
    clientKeyPath: paths.keyPath, claude: { port: (gateway.address() as AddressInfo).port, caCertPath: paths.caPath } } };
  const calls: PrivacyCalls = { files: [], directories: [] };
  const open = (file: boolean) => openReviewClaudeRoute(connector,
    { platform: "win32", windowsPrivacy: fakePrivacy({ file, directory: true }, calls) });

  const opened = await open(true);
  assert.ok("env" in opened, JSON.stringify(opened));
  opened.release();
  assert.match(heads[0]!, /Proxy-Authorization: Bearer clk-gateway-key/u);
  assert.deepEqual(calls.files, [paths.keyPath]);
  status = "502 Bad Gateway";
  assert.deepEqual(await open(true), { refusal: "The gateway answered HTTP 502" });
  const before = heads.length;
  assert.deepEqual(await open(false), { refusal: "The pool route is unusable: gateway-key-unsafe" });
  assert.equal(heads.length, before);
  assert.equal(existsSync(connector.paths.stateRoot), false);
});

void test("Claude lanes use the default renderer whatever the user's settings say", posixOnly, async (context) => {
  const paths = scratch(context);
  const project = join(paths.root, "project");
  mkdirSync(join(project, ".claude"), { recursive: true });
  for (const preference of [
    { user: undefined, shared: undefined, local: undefined, expected: "default" },
    { user: "fullscreen", shared: undefined, local: undefined, expected: "default" },
    { user: undefined, shared: "fullscreen", local: undefined, expected: "default" },
    { user: "fullscreen", shared: "default", local: "fullscreen", expected: "default" },
  ]) {
    const route = new GatewayLaunchRoute({
      ports: { claude: 18456 }, clientKeyPath: paths.keyPath,
      claudeCaCertPath: paths.caPath, routeDirectory: paths.routeDirectory,
      claudeHome: paths.root,
    });
    writeFileSync(join(paths.root, "settings.json"), JSON.stringify({ tui: preference.user }));
    writeFileSync(join(project, ".claude", "settings.json"), JSON.stringify({ tui: preference.shared }));
    writeFileSync(join(project, ".claude", "settings.local.json"), JSON.stringify({ tui: preference.local }));
    const outcome = await route.launchArgs("claude", "w1:p1", project);
    const settings = JSON.parse(readFileSync(flagsOf(outcome)[1] ?? "", "utf8")) as { tui?: unknown };
    assert.equal(settings.tui, preference.expected);
    for (const workingDirectory of [project, undefined]) {
      const direct = await launchArgsWith(new LaunchRouteTable(undefined), undefined, "claude", "w1:p2", 1000, paths.files, paths.root,
        workingDirectory, () => Promise.resolve(project));
      assert.deepEqual(JSON.parse(readFileSync(flagsOf(direct)[1]!, "utf8")), { tui: preference.expected });
      if (direct.accepted) direct.release?.();
    }
    if (outcome.accepted) outcome.release?.();
  }
});

void test("the Claude gateway settings supply a public bearer placeholder without a local vendor login", posixOnly, async (context) => {
  const paths = scratch(context);
  const outcome = await routeFor(paths).launchArgs("claude", "w1:p1");
  const settingsFile = flagsOf(outcome)[1] ?? "";
  const settings = JSON.parse(readFileSync(settingsFile, "utf8")) as { env: Record<string, unknown> };
  assert.equal(settings.env["ANTHROPIC_AUTH_TOKEN"], "cairn-gateway-placeholder");
  assert.equal(flagsOf(outcome).join(" ").includes("cairn-gateway-placeholder"), false);
  assert.equal(statSync(settingsFile).uid, process.getuid?.());
  if (!outcome.accepted) throw new Error("Claude route refused");
  outcome.release?.();
  assert.equal(existsSync(settingsFile), false);
});

void test("the Claude route is a per-agent settings file carrying the shim's proxy variables, the CA and the loopback bypass", posixOnly, async (context) => {
  const paths = scratch(context);
  const flags = flagsOf(await routeFor(paths).launchArgs("claude", "w1:p1"));
  assert.equal(flags.length, 2);
  assert.equal(flags[0], "--settings");
  const settingsFile = flags[1] ?? "";
  assert.equal(dirname(settingsFile), paths.routeDirectory);
  assert.equal(flags.join(" ").includes(KEY), false);
  const written = JSON.parse(readFileSync(settingsFile, "utf8")) as { env: Record<string, string> };
  const proxyUrl = written.env["HTTPS_PROXY"] ?? "";
  assert.match(proxyUrl, /^http:\/\/127\.0\.0\.1:\d+$/u);
  assert.notEqual(new URL(proxyUrl).port, "18456", "the lane gets its own port, not the gateway's");
  assert.deepEqual(written, {
    tui: "default",
    env: {
      ANTHROPIC_AUTH_TOKEN: "cairn-gateway-placeholder",
      DISABLE_AUTOUPDATER: "1",
      NODE_EXTRA_CA_CERTS: paths.caPath,
      HTTPS_PROXY: proxyUrl,
      HTTP_PROXY: proxyUrl,
      ALL_PROXY: proxyUrl,
      https_proxy: proxyUrl,
      http_proxy: proxyUrl,
      all_proxy: proxyUrl,
      NO_PROXY: "localhost,127.0.0.1,::1",
      no_proxy: "localhost,127.0.0.1,::1",
    },
  });
  assert.equal(statSync(settingsFile).mode & 0o777, 0o600);
  assert.equal(statSync(paths.routeDirectory).mode & 0o777, 0o700);
  const other = flagsOf(await routeFor(paths).launchArgs("claude", "w1:p2"))[1];
  assert.notEqual(other, settingsFile);
});

const MARKER = "cairn-inert-marker-5453";
const PROXY_NAMES = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"];

function settingsEnv(flags: readonly string[]): Record<string, string> {
  return (JSON.parse(readFileSync(flags[1] ?? "", "utf8")) as { env: Record<string, string> }).env;
}

async function exchange(port: number, request: string): Promise<string> {
  const socket = createConnection({ host: "127.0.0.1", port });
  let reply = "";
  socket.on("data", (chunk: Buffer) => { reply += chunk.toString("latin1"); });
  socket.write(request);
  await once(socket, "close");
  return reply;
}

void test("no proxy variable, settings file, route file or launch flag handed to a Claude lane holds the gateway key, in member and gateway-host modes", posixOnly, async (context) => {
  for (const mode of ["client", "gateway"] as const) {
    const paths = scratch(context);
    writeFileSync(paths.keyPath, `${MARKER}\n`, { mode: 0o600 });
    const gateway = new ModelGateway({
      secret: FLEET_SECRET, nodeId: "test-node", stateRoot: join(paths.root, "state"), claudeHome: paths.root,
      onDiagnostic: () => undefined,
      config: { mode, relayUrl: "ws://127.0.0.1:9", clientKeyPath: paths.keyPath, claude: { port: 18456, caCertPath: paths.caPath } },
    });
    mkdirSync(paths.routeDirectory, { recursive: true, mode: 0o700 });
    const oldProxy = `http://${MARKER}@127.0.0.1:18456`;
    writeFileSync(join(paths.routeDirectory, `claude-${Buffer.from("w1:old").toString("hex")}-000000000000.json`),
      JSON.stringify({ env: Object.fromEntries(PROXY_NAMES.map((name) => [name, oldProxy])) }), { mode: 0o600 });
    gateway.route.recover();
    await gateway.route.prepare();
    for (const managed of [false, true]) {
      const outcome = await gateway.route.launchArgs(null, "claude", `w1:${mode}-${String(managed)}`, undefined, managed ? { model: "opus" } : undefined, managed);
      context.after(() => { if (outcome.accepted) outcome.release?.(); });
      const flags = flagsOf(outcome);
      const proxies = PROXY_NAMES.map((name) => settingsEnv(flags)[name] ?? "");
      const routeFiles = readdirSync(paths.routeDirectory).map((name) => readFileSync(join(paths.routeDirectory, name), "utf8"));
      assert.equal([...flags, ...proxies, ...routeFiles].filter((surface) => surface.includes(MARKER)).length, 0, `${mode}: no lane surface holds the key`);
      assert.equal(proxies.filter((value) => /^http:\/\/127\.0\.0\.1:\d+$/u.test(value)).length, PROXY_NAMES.length, `${mode}: every proxy is a bare loopback URL`);
    }
  }
});

void test("connector recovery retires a pre-upgrade keyed settings file from the standalone profile directory and keeps its key-free files", posixOnly, (context) => {
  const paths = scratch(context);
  const stateRoot = join(paths.root, "state");
  const profileDirectory = join(stateRoot, "claude-profile-launch", "gateway-routes");
  mkdirSync(profileDirectory, { recursive: true, mode: 0o700 });
  const keyed = join(profileDirectory, `claude-${Buffer.from("w1:old").toString("hex")}-000000000000.json`);
  const keyFree = join(profileDirectory, `claude-${Buffer.from("w1:new").toString("hex")}-000000000000.json`);
  writeFileSync(keyed, JSON.stringify({ env: { HTTPS_PROXY: `http://${MARKER}@127.0.0.1:18456` } }), { mode: 0o600 });
  writeFileSync(keyFree, JSON.stringify({ env: { HTTPS_PROXY: "http://127.0.0.1:18457" } }), { mode: 0o600 });
  const gateway = new ModelGateway({
    secret: FLEET_SECRET, nodeId: "test-node", stateRoot, claudeHome: paths.root,
    onDiagnostic: () => undefined,
    config: { mode: "client", relayUrl: "ws://127.0.0.1:9", clientKeyPath: paths.keyPath, claude: { port: 18456, caCertPath: paths.caPath } },
  });
  gateway.route.recover();
  assert.equal(existsSync(keyed), false, "the keyed profile settings file is retired");
  assert.equal(existsSync(keyFree), true, "a running profile lane's key-free file is left to its own process");
});

void test("a CONNECT that reaches upstream without the connector's authentication is refused, upstream sees zero requests", posixOnly, async (context) => {
  const paths = scratch(context);
  const heads: string[] = [];
  const upstream = createServer((socket) => {
    let text = "";
    socket.on("data", (chunk: Buffer) => {
      text += chunk.toString("latin1");
      if (!text.includes("\r\n\r\n")) return;
      heads.push(text);
      socket.end("HTTP/1.1 200 Connection Established\r\n\r\n");
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  context.after(() => upstream.close());
  const outcome = await routeFor(paths, { claude: (upstream.address() as AddressInfo).port }).launchArgs("claude", "w1:p1");
  context.after(() => { if (outcome.accepted) outcome.release?.(); });
  const ingress = Number(new URL(settingsEnv(flagsOf(outcome))["HTTPS_PROXY"] ?? "").port);
  const forged = "CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\nProxy-Authorization: Bearer forged-by-lane\r\n\r\n";
  assert.match(await exchange(ingress, forged), /^HTTP\/1\.1 200 /u, "with the connector's key the tunnel opens");
  assert.equal(heads.length, 1);
  assert.equal(heads[0]?.includes(`Proxy-Authorization: Bearer ${KEY}\r\n`), true, "upstream sees the connector's key");
  assert.equal(heads[0]?.includes("forged-by-lane"), false, "the lane's header carries no authority");
  rmSync(paths.keyPath);
  const refusals: readonly (readonly [string, number])[] = [
    [forged, 503],
    ["GET http://api.anthropic.com/ HTTP/1.1\r\nHost: api.anthropic.com\r\n\r\n", 405],
    ["not a request\r\n\r\n", 400],
  ];
  for (const [request, status] of refusals) {
    assert.match(await exchange(ingress, request), new RegExp(`^HTTP/1\\.1 ${String(status)} `, "u"));
  }
  assert.equal(heads.length, 1, "no refused request reached upstream");
});

const CODEX_PATH = "/backend-api/codex";

function headerOf(head: string, name: string): string | undefined {
  return new RegExp(`^${name}: (.*)\\r$`, "imu").exec(head)?.[1];
}

function codexPort(flags: readonly string[]): number {
  const baseUrl = flags.find((flag) => flag.startsWith("model_providers.cairn-gateway.base_url="));
  return Number(new RegExp(`^model_providers\\.cairn-gateway\\.base_url='http://127\\.0\\.0\\.1:(\\d+)${CODEX_PATH}'$`, "u").exec(baseUrl ?? "")?.[1]);
}

void test("nothing handed to a Codex lane holds the gateway key, and its provider reaches the gateway through the connector's own port, in member and gateway-host modes", posixOnly, async (context) => {
  for (const mode of ["client", "gateway"] as const) {
    const paths = scratch(context);
    writeFileSync(paths.keyPath, `${MARKER}\n`, { mode: 0o600 });
    const gateway = new ModelGateway({
      secret: FLEET_SECRET, nodeId: "test-node", stateRoot: join(paths.root, "state"), claudeHome: paths.root, onDiagnostic: () => undefined,
      config: { mode, relayUrl: "ws://127.0.0.1:9", clientKeyPath: paths.keyPath, codex: { port: 18455 } },
    });
    context.after(() => gateway.route.stop());
    const flags = flagsOf(await gateway.route.launchArgs(null, "codex", `w1:${mode}`));
    assert.deepEqual(flags, [
      "-c", "model_providers.cairn-gateway.name='openai'",
      "-c", `model_providers.cairn-gateway.base_url='http://127.0.0.1:${String(codexPort(flags))}${CODEX_PATH}'`,
      "-c", "model_providers.cairn-gateway.wire_api='responses'",
      "-c", "model_providers.cairn-gateway.supports_websockets=true",
      "-c", "model_provider='cairn-gateway'",
    ], `${mode}: the configured provider names the gateway and has no auth command`);
    assert.equal(flags.some((flag) => flag.includes(MARKER) || flag.includes(paths.keyPath)), false, `${mode}: no launch argument names the key or its file`);
    assert.notEqual(codexPort(flags), 18455, `${mode}: the lane's port sits in front of the gateway port`);
  }
});

void test("the connector moves this member's Codex block to its live port and release at start, and no other member's", posixOnly, async (context) => {
  const paths = scratch(context);
  const config = join(paths.root, "codex.toml");
  const record = join(paths.root, "install-record.json");
  await writeCodexDefault(config, { port: 1, node: "/node", entry: "/releases/older/packages/cli/dist/bin.js" });
  const start = async (recordedNode: string) => {
    writeFileSync(record, JSON.stringify({ member: { nodeId: recordedNode }, codexDefaultConfig: config }));
    const gateway = new ModelGateway({
      secret: FLEET_SECRET, nodeId: "test-node", stateRoot: join(paths.root, "state"), claudeHome: paths.root, installRecordPath: record,
      onDiagnostic: () => undefined,
      config: { mode: "gateway", relayUrl: "ws://127.0.0.1:9", clientKeyPath: paths.keyPath, codex: { port: 18455 } },
    });
    context.after(() => gateway.stop());
    await gateway.start();
    const port = (await gateway.route.openCodexIngress()).port;
    await gateway.stop();
    return port;
  };
  await start("other-node");
  assert.match(readFileSync(config, "utf8"), /127\.0\.0\.1:1\//u);
  const port = await start("test-node");
  const moved = readFileSync(config, "utf8");
  assert.ok(moved.includes(`127.0.0.1:${String(port)}/`));
  const entry = fileURLToPath(new URL("../../cli/dist/bin.js", import.meta.url));
  assert.ok(moved.includes(JSON.stringify([entry, "codex-gateway-check", String(port)])), moved);
});

void test("a start takes the block out once Codex has no gateway, and keeps it when only the port fails", posixOnly, async (context) => {
  const paths = scratch(context);
  const config = join(paths.root, "codex.toml");
  const record = join(paths.root, "install-record.json");
  const state = join(paths.root, "state");
  mkdirSync(join(state, "codex-ingress-port"), { recursive: true });
  writeFileSync(record, JSON.stringify({ member: { nodeId: "test-node" }, codexDefaultConfig: config }));
  const present = async () => {
    await writeCodexDefault(config, { port: 1, node: "/node", entry: "/bin.js" });
    assert.match(readFileSync(config, "utf8"), /cairn model gateway/u);
  };
  const drop = (codex: object | undefined) => dropCodexDefaultWithoutGateway({ codex, stateRoot: state, nodeId: "test-node",
    installRecordPath: record, onDiagnostic: () => undefined });
  await present();
  const gatewayConfig = { mode: "gateway" as const, relayUrl: "ws://127.0.0.1:9", clientKeyPath: paths.keyPath, codex: { port: 18456 } };
  const gateway = new ModelGateway({ secret: FLEET_SECRET, nodeId: "test-node", stateRoot: state, claudeHome: paths.root,
    installRecordPath: record, onDiagnostic: () => undefined, config: gatewayConfig });
  context.after(() => gateway.stop());
  await drop(gatewayConfig.codex);
  await assert.rejects(gateway.start(), "the port file cannot be written");
  assert.match(readFileSync(config, "utf8"), /cairn model gateway/u);
  await drop(undefined);
  assert.equal(readFileSync(config, "utf8"), "");
  await present();
  writeFileSync(fleetModeRecordPath(state), JSON.stringify({ mode: "own-logins" }));
  await drop(gatewayConfig.codex);
  assert.equal(readFileSync(config, "utf8"), "");
});

async function recordingUpstream(context: TestContext): Promise<Readonly<{ port: number; heads: string[] }>> {
  const heads: string[] = [];
  const upstream = createServer((socket) => {
    let text = "";
    socket.on("data", (chunk: Buffer) => {
      text += chunk.toString("latin1");
      if (!text.includes("\r\n\r\n")) return;
      heads.push(text);
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  context.after(() => upstream.close());
  return { port: (upstream.address() as AddressInfo).port, heads };
}

void test("the Codex port adds the connector's key to each request, drops the lane's credentials, and forwards only the Codex path", posixOnly, async (context) => {
  const paths = scratch(context);
  const upstream = await recordingUpstream(context);
  const route = routeFor(paths, { codex: upstream.port });
  context.after(() => route.stop());
  const lane = codexPort(flagsOf(await route.launchArgs("codex", "w1:p1")));
  const post = `POST ${CODEX_PATH}/responses HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer forged-by-lane\r\nConnection: keep-alive\r\nContent-Length: 5\r\n\r\nhello`;
  assert.match(await exchange(lane, post), /^HTTP\/1\.1 200 /u);
  const head = upstream.heads[0] ?? "";
  assert.equal(headerOf(head, "Authorization"), `Bearer ${KEY}`, "upstream sees the connector's key");
  assert.equal(head.includes("forged-by-lane") || head.includes("keep-alive"), false, "the lane's credential and keep-alive are dropped");
  assert.equal(head.includes("Connection: close\r\n") && head.endsWith("\r\n\r\nhello"), true, "one request per connection, body intact");
  const socket = `GET ${CODEX_PATH}/responses HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`;
  await exchange(lane, socket);
  assert.equal(headerOf(upstream.heads[1] ?? "", "Connection") === "Upgrade" && headerOf(upstream.heads[1] ?? "", "Authorization") === `Bearer ${KEY}`, true, "a WebSocket upgrade keeps its upgrade");
  const rotated = `${KEY}-rotated`;
  writeFileSync(paths.keyPath, `${rotated}\n`, { mode: 0o600 });
  await exchange(lane, post);
  assert.equal(headerOf(upstream.heads[2] ?? "", "Authorization"), `Bearer ${rotated}`, "a replaced key file takes effect on the next request");
  const refused: readonly (readonly [string, number])[] = [
    [`GET /v1/models HTTP/1.1\r\nHost: x\r\n\r\n`, 403],
    [`GET ${CODEX_PATH}/../admin HTTP/1.1\r\nHost: x\r\n\r\n`, 403],
    [`CONNECT model:443 HTTP/1.1\r\nHost: x\r\n\r\n`, 405],
    ["not a request\r\n\r\n", 400],
  ];
  for (const [request, status] of refused) assert.match(await exchange(lane, request), new RegExp(`^HTTP/1\\.1 ${String(status)} `, "u"));
  rmSync(paths.keyPath);
  assert.match(await exchange(lane, post), /^HTTP\/1\.1 503 /u);
  assert.equal(upstream.heads.length, 3, "no refused request reached upstream");
});

void test("a restarted connector reopens the Codex port a running lane already holds", posixOnly, async (context) => {
  const paths = scratch(context);
  const portPath = join(paths.root, "state", "codex-ingress-port");
  const routeAt = (): GatewayLaunchRoute => new GatewayLaunchRoute({
    ports: { codex: 18455 }, clientKeyPath: paths.keyPath, routeDirectory: paths.routeDirectory, codexIngressPortPath: portPath,
  });
  const first = routeAt();
  const before = codexPort(flagsOf(await first.launchArgs("codex", "w1:p1")));
  first.stop();
  const second = routeAt();
  context.after(() => second.stop());
  assert.equal(codexPort(flagsOf(await second.launchArgs("codex", "w1:p1"))), before);
});

void test("a missing, shared, linked or malformed key refuses the route", posixOnly, async () => {
  const paths = scratch();
  try {
    const route = routeFor(paths);
    assert.deepEqual(route.report("codex"), { route: "configured", label: "model gateway" });
    chmodSync(paths.keyPath, 0o640);
    assert.deepEqual(route.report("codex"), { route: "unusable", reason: "gateway-key-unsafe" });
    const refusal = await route.launchArgs("claude", "w1:p1");
    assert.deepEqual(refusal, { accepted: false, reason: "the claude launch route is unusable: gateway-key-unsafe" });
    assert.equal(existsSync(paths.routeDirectory), false);
    chmodSync(paths.keyPath, 0o600);
    const linked = join(paths.root, "linked-key");
    symlinkSync(paths.keyPath, linked);
    assert.deepEqual(readClientKey(linked), { kind: "unusable", reason: "gateway-key-unsafe" });
    assert.deepEqual(readClientKey(join(paths.root, "absent")), { kind: "unusable", reason: "gateway-key-missing" });
    writeFileSync(paths.keyPath, "two words\n", { mode: 0o600 });
    assert.deepEqual(readClientKey(paths.keyPath), { kind: "unusable", reason: "gateway-key-unsafe" });
    writeFileSync(paths.keyPath, "", { mode: 0o600 });
    assert.deepEqual(readClientKey(paths.keyPath), { kind: "unusable", reason: "gateway-key-unsafe" });
    writeFileSync(paths.keyPath, "k".repeat(5000), { mode: 0o600 });
    assert.deepEqual(readClientKey(paths.keyPath), { kind: "unusable", reason: "gateway-key-unsafe" });
    rmSync(paths.keyPath);
    assert.deepEqual(route.report("claude"), { route: "unusable", reason: "gateway-key-missing" });
  } finally {
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test("a second start on an occupied pane leaves the running agent's settings file alone, and its release removes only its own", posixOnly, async () => {
  const paths = scratch();
  try {
    const route = routeFor(paths);
    const first = await route.launchArgs("claude", "w1:p1");
    const firstFile = flagsOf(first)[1] ?? "";
    const firstSettings = readFileSync(firstFile, "utf8");
    if (first.accepted) first.settle?.();
    route.observe({ event: "agent.list", agents: [agentIn("w1:p1")] });
    writeFileSync(paths.keyPath, "clk-gateway-key-rotated-0002\n", { mode: 0o600 });
    const second = await route.launchArgs("claude", "w1:p1");
    const secondFile = flagsOf(second)[1] ?? "";
    assert.notEqual(secondFile, firstFile);
    assert.equal(readFileSync(firstFile, "utf8"), firstSettings, "the running agent's file is untouched");
    if (second.accepted) second.release?.();
    assert.equal(existsSync(secondFile), false);
    assert.equal(existsSync(firstFile), true);
    route.observe({ event: "pane.exited", data: { pane_id: "w1:p1", workspace_id: "w1" } });
    assert.deepEqual(readdirSync(paths.routeDirectory), [], "the pane's exit removes its files");
  } finally {
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test("a missing TeamClaude CA refuses the Claude route and leaves Codex served", posixOnly, async () => {
  const paths = scratch();
  try {
    rmSync(paths.caPath);
    const route = routeFor(paths);
    assert.deepEqual(route.report("claude"), { route: "unusable", reason: "route-target-missing" });
    assert.equal((await route.launchArgs("claude", "w1:p1")).accepted, false);
    assert.equal((await route.launchArgs("codex", "w1:p1")).accepted, true);
  } finally {
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test("with a gateway both CLIs take the gateway route over any configured one, and without one each takes its configured route", posixOnly, async context => {
  const paths = scratch(context);
  const [harness, balancer] = await Promise.all([startRelay(2), startBalancer(answering(echo))]);
  const pool = new GatewayStreamPool({
    relayUrl: harness.relayUrl, secret: GATEWAY_SECRET, ports: { claude: balancer.port, codex: balancer.port }, clock: harness.clock,
  });
  pool.start();
  try {
    await until(() => harness.relay.counts().idlePool === 2);
    const table = new LaunchRouteTable({
      claude: { label: "teamclaude", settingsFile: paths.settingsPath },
      codex: { label: "codex-lb", modelProvider: "codex-lb" },
    });
    const gateway = new ModelGateway({
      config: {
        mode: "client", relayUrl: harness.relayUrl, clientKeyPath: paths.keyPath,
        claude: { port: 18456, caCertPath: paths.caPath }, codex: { port: 18455 },
      },
      secret: FLEET_SECRET,
      nodeId: "test-node",
      stateRoot: join(paths.root, "state"),
      claudeHome: paths.root,
      clock: harness.clock,
      onDiagnostic: () => undefined,
    });
    assert.deepEqual(launchRoutesWith(table, gateway), {
      claude: { route: "configured", label: "model gateway" },
      codex: { route: "configured", label: "model gateway" },
      muse: { route: "unusable", reason: "missing-route-key" }, gemini: { route: "none" },
    });
    // No Gemini port means no way to the balancer, so Muse is refused rather than started on its own sign-in.
    assert.partialDeepStrictEqual(await launchArgsWith(table, gateway, "muse", "w1:p1", 100, paths.files),
      { accepted: false, code: "gateway-unreachable", startCause: "Gateway route missing." });
    const codex = await launchArgsWith(table, gateway, "codex", "w1:p1", RELAY_HANDSHAKE_MILLISECONDS, paths.files);
    assert.equal(codex.accepted && codex.flags.includes("model_provider='cairn-gateway'"), true);
    const claude = await launchArgsWith(table, gateway, "claude", "w1:p1", RELAY_HANDSHAKE_MILLISECONDS, paths.files);
    assert.equal(claude.accepted && claude.flags[1]?.startsWith(join(paths.root, "state", "gateway-routes")), true);
    assert.deepEqual(launchRoutesWith(table, undefined), table.report());
    assert.deepEqual(await launchArgsWith(table, undefined, "claude", "w1:p1", RELAY_HANDSHAKE_MILLISECONDS, paths.files), table.launchArgs("claude"));
    assert.deepEqual(await launchArgsWith(table, undefined, "codex", "w1:p1", RELAY_HANDSHAKE_MILLISECONDS, paths.files), table.launchArgs("codex"));
  } finally {
    await pool.stop();
    await Promise.all([balancer.close(), harness.close()]);
  }
});

void test("a gateway client starts and routes both agents on the configured ports with another listener held", posixOnly, async (context) => {
  const paths = scratch(context);
  const relay = await startRelay(2);
  context.after(() => relay.close());
  const held = await startBalancer(answering(echo));
  context.after(() => held.close());
  const claude = await startBalancer(answering(echo));
  const codex = await startBalancer(answering(echo));
  const config = { mode: "client" as const, relayUrl: relay.relayUrl, clientKeyPath: paths.keyPath,
    claude: { port: claude.port, caCertPath: paths.caPath }, codex: { port: codex.port } };
  const gatewayOptions = {
    secret: FLEET_SECRET, nodeId: "test-node", stateRoot: join(paths.root, "state"), claudeHome: paths.root,
    clock: relay.clock, onDiagnostic: () => undefined,
  };
  const collision = new ModelGateway({ ...gatewayOptions, config: { mode: config.mode, relayUrl: config.relayUrl, clientKeyPath: config.clientKeyPath,
    claude: { ...config.claude, port: held.port } } });
  const gateway = new ModelGateway({ ...gatewayOptions, config });
  try {
    await Promise.all([claude.close(), codex.close()]);
    await assert.rejects(collision.start(), { code: "EADDRINUSE" });
    await gateway.start();
    for (const port of [claude.port, codex.port]) {
      const socket = createConnection({ host: "127.0.0.1", port });
      try { await once(socket, "connect"); }
      finally { socket.destroy(); }
    }
    const claudeFlags = flagsOf(await gateway.route.launchArgs(null, "claude", "w1:p1"));
    const claudeProxy = (JSON.parse(readFileSync(claudeFlags[1]!, "utf8")) as { env: Record<string, string> }).env["HTTPS_PROXY"] ?? "";
    assert.match(claudeProxy, /^http:\/\/127\.0\.0\.1:\d+$/u);
    assert.notEqual(new URL(claudeProxy).port, String(claude.port), "the lane's port sits in front of the gateway listener");
    const codexFlags = flagsOf(await gateway.route.launchArgs(null, "codex", "w1:p2"));
    assert.notEqual(codexPort(codexFlags), codex.port, "the lane's port sits in front of the gateway listener");
    assert.ok(codexPort(codexFlags) > 0);
  } finally { await Promise.all([gateway.stop(), collision.stop()]); }
});

const READ_GRACE_MS = 5 * 60_000;

void test("a settings file is removed when its pane closes, or by the second listing without its Claude after the read grace", posixOnly, async () => {
  const paths = scratch();
  try {
    let nowMs = 1_000_000;
    const route = routeFor(paths, undefined, undefined, () => nowMs);
    const started = [await route.launchArgs("claude", "w1:p1"), await route.launchArgs("claude", "w1:p2")];
    const [closing = "", leaving = ""] = started.map((outcome) => flagsOf(outcome)[1] ?? "");
    for (const outcome of started) if (outcome.accepted) outcome.settle?.();
    route.observe({ event: "pane.closed", data: { pane_id: "w1:p1", workspace_id: "w1" } });
    assert.equal(existsSync(closing), false, "a closed pane's file goes at once");
    nowMs += READ_GRACE_MS - 1;
    route.observe({ event: "agent.list", agents: [] });
    route.observe({ event: "agent.list", agents: [] });
    assert.equal(existsSync(leaving), true, "listings just inside the read grace keep the file");
    nowMs += 2;
    route.observe({ event: "agent.list", agents: [] });
    assert.equal(existsSync(leaving), true, "one listing without Claude after the grace keeps the file");
    route.observe({ event: "agent.list", agents: [] });
    assert.equal(existsSync(leaving), false, "a second listing without Claude after the grace removes the file");
    assert.deepEqual(readdirSync(paths.routeDirectory), []);
  } finally {
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test("a settled settings file outlives a shell integration's agent in its pane until Claude has had time to read it", posixOnly, async (context) => {
  const paths = scratch(context);
  let nowMs = 1_000_000;
  const files = new ClaudeSettingsFiles({ routeDirectory: join(paths.root, "state", "claude-settings"), now: () => nowMs });
  const shellIntegration = await files.launch("w6CM:p1", { tui: "default" });
  const unlisted = await files.launch("w6CN:p1", { tui: "default" });
  const [shellIntegrationFile = "", unlistedFile = ""] = [shellIntegration, unlisted].map((outcome) => flagsOf(outcome)[1] ?? "");
  for (const outcome of [shellIntegration, unlisted]) if (outcome.accepted) outcome.settle?.();
  // Herdr lists a shell integration's kiro-cli in the pane before the typed claude starts.
  files.observe({ event: "agent.list", agents: [agentIn("w6CM:p1", "kiro")] });
  files.observe({ event: "agent.list", agents: [] });
  files.observe({ event: "agent.list", agents: [] });
  assert.equal(existsSync(shellIntegrationFile), true, "another agent and then none in the pane do not end the launch inside the grace");
  assert.equal(existsSync(unlistedFile), true, "a launch not yet listed keeps its file inside the grace");
  nowMs += READ_GRACE_MS;
  files.observe({ event: "agent.list", agents: [agentIn("w6CM:p1", "kiro")] });
  files.observe({ event: "agent.list", agents: [agentIn("w6CM:p1", "kiro")] });
  assert.equal(existsSync(shellIntegrationFile), false, "before Claude is seen, only a Claude row counts as the launch");
  assert.equal(existsSync(unlistedFile), false);
});

void test("a running Claude keeps its settings file after the read grace while its pane lists any agent", posixOnly, async (context) => {
  const paths = scratch(context);
  let nowMs = 1_000_000;
  const files = new ClaudeSettingsFiles({ routeDirectory: join(paths.root, "state", "claude-settings"), now: () => nowMs });
  const [seen, named, unnamed] = [await files.launch("w1:p1", {}), await files.launch("w1:p2", {}), await files.launch("w1:p3", {})];
  const [seenFile = "", namedFile = "", unnamedFile = ""] = [seen, named, unnamed].map((outcome) => flagsOf(outcome)[1] ?? "");
  for (const outcome of [seen, named, unnamed]) if (outcome.accepted) outcome.settle?.();
  files.observe({ event: "agent.list", agents: [agentIn("w1:p1")] });
  nowMs += READ_GRACE_MS;
  for (const agent of ["kiro", "codex", null]) {
    files.observe({ event: "agent.list", agents: [agentIn("w1:p1", agent), agentIn("w1:p2"), agentIn("w1:p3", null)] });
  }
  assert.equal(existsSync(seenFile), true, "once Claude is seen, any row in its pane keeps the file");
  assert.equal(existsSync(namedFile), true, "a Claude row keeps a file after the grace");
  assert.equal(existsSync(unnamedFile), false, "a row that names no agent is not the launched Claude");
  files.observe({ event: "agent.list", agents: [agentIn("w1:p2")] });
  files.observe({ event: "agent.list", agents: [agentIn("w1:p1", "kiro"), agentIn("w1:p2")] });
  files.observe({ event: "agent.list", agents: [] });
  assert.equal(existsSync(seenFile), true, "a listing of the pane resets the missed count");
  assert.equal(existsSync(namedFile), true);
  files.observe({ event: "agent.list", agents: [] });
  assert.equal(existsSync(seenFile), false, "two listings in a row without the pane remove the file");
  assert.equal(existsSync(namedFile), false);
});

void test("the read grace follows the monotonic clock, not the wall clock", posixOnly, async (context) => {
  const paths = scratch(context);
  let wallNowMs = Date.now();
  context.mock.method(Date, "now", () => wallNowMs);
  const files = new ClaudeSettingsFiles({ routeDirectory: join(paths.root, "state", "claude-settings") });
  const launched = await files.launch("w1:p1", {});
  const file = flagsOf(launched)[1] ?? "";
  if (launched.accepted) launched.settle?.();
  wallNowMs += 2 * READ_GRACE_MS;
  files.observe({ event: "agent.list", agents: [] });
  files.observe({ event: "agent.list", agents: [] });
  assert.equal(existsSync(file), true, "a wall clock step does not end the grace");
});

void test("a restarted connector takes over the settings files it finds, and an orphan's grace runs from the file's age", posixOnly, async () => {
  const paths = scratch();
  try {
    const before = routeFor(paths);
    const running = flagsOf(await before.launchArgs("claude", "w1:p1"))[1] ?? "";
    const orphaned = flagsOf(await before.launchArgs("claude", "w1:p2"))[1] ?? "";
    const recent = flagsOf(await before.launchArgs("claude", "w1:p3"))[1] ?? "";
    const aged = new Date(Date.now() - 2 * READ_GRACE_MS);
    for (const file of [running, orphaned]) utimesSync(file, aged, aged);
    writeFileSync(join(paths.routeDirectory, "claude-leftover.json"), "{}");
    let nowMs = 1_000_000;
    const after = routeFor(paths, undefined, undefined, () => nowMs);
    after.recover();
    assert.equal(existsSync(join(paths.routeDirectory, "claude-leftover.json")), false, "a file that is not a pane's is removed");
    after.observe({ event: "agent.list", agents: [agentIn("w1:p1")] });
    after.observe({ event: "agent.list", agents: [agentIn("w1:p1")] });
    assert.equal(existsSync(running), true, "a listed Claude keeps its file");
    assert.equal(existsSync(orphaned), false, "a file older than the grace goes after two listings without its pane");
    assert.equal(existsSync(recent), true, "a recent file waits out the rest of its grace");
    nowMs += READ_GRACE_MS;
    after.observe({ event: "agent.list", agents: [agentIn("w1:p1")] });
    after.observe({ event: "agent.list", agents: [agentIn("w1:p1")] });
    assert.equal(existsSync(recent), false);
    after.observe({ event: "pane.exited", data: { pane_id: "w1:p1", workspace_id: "w1" } });
    assert.equal(existsSync(running), false);
  } finally {
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test("after a restart, an aged file is kept while its pane lists any agent, and goes after two listings without it", posixOnly, async (context) => {
  const paths = scratch(context);
  const routeDirectory = join(paths.root, "state", "claude-settings");
  const running = flagsOf(await new ClaudeSettingsFiles({ routeDirectory }).launch("w1:p1", {}))[1] ?? "";
  const aged = new Date(Date.now() - 2 * READ_GRACE_MS);
  utimesSync(running, aged, aged);
  const after = new ClaudeSettingsFiles({ routeDirectory, now: () => 1_000_000 });
  after.recover();
  for (const agent of ["kiro", null, "claude"]) after.observe({ event: "agent.list", agents: [agentIn("w1:p1", agent)] });
  assert.equal(existsSync(running), true, "a recovered file has no history, so any row in its pane keeps it");
  after.observe({ event: "agent.list", agents: [] });
  after.observe({ event: "agent.list", agents: [] });
  assert.equal(existsSync(running), false, "two listings without the pane remove it");
});

void test("a recovered file part way through its grace waits out only the rest of it", posixOnly, async (context) => {
  const paths = scratch(context);
  const routeDirectory = join(paths.root, "state", "claude-settings");
  const wallNowMs = 1_800_000_000_000;
  context.mock.method(Date, "now", () => wallNowMs);
  const halfAged = flagsOf(await new ClaudeSettingsFiles({ routeDirectory }).launch("w1:p1", {}))[1] ?? "";
  const modified = new Date(wallNowMs - READ_GRACE_MS / 2);
  utimesSync(halfAged, modified, modified);
  let nowMs = 1_000_000;
  const after = new ClaudeSettingsFiles({ routeDirectory, now: () => nowMs });
  after.recover();
  nowMs += READ_GRACE_MS / 2 - 1;
  after.observe({ event: "agent.list", agents: [] });
  after.observe({ event: "agent.list", agents: [] });
  assert.equal(existsSync(halfAged), true, "listings just inside the rest of the grace keep the file");
  nowMs += 2;
  after.observe({ event: "agent.list", agents: [] });
  after.observe({ event: "agent.list", agents: [] });
  assert.equal(existsSync(halfAged), false, "two listings after the rest of the grace remove the file");
});

void test("recover() tracks a settings-named link it cannot follow instead of failing the connector start", posixOnly, async (context) => {
  const paths = scratch(context);
  const routeDirectory = join(paths.root, "state", "claude-settings");
  const regular = flagsOf(await new ClaudeSettingsFiles({ routeDirectory }).launch("w1:p1", {}))[1] ?? "";
  const looping = join(routeDirectory, `claude-${Buffer.from("w1:p2").toString("hex")}-0123456789ab.json`);
  const dangling = join(routeDirectory, `claude-${Buffer.from("w1:p3").toString("hex")}-0123456789ab.json`);
  symlinkSync(looping, looping);
  symlinkSync(join(routeDirectory, "missing.json"), dangling);
  let nowMs = 1_000_000;
  const after = new ClaudeSettingsFiles({ routeDirectory, now: () => nowMs });
  assert.doesNotThrow(() => after.recover());
  nowMs += READ_GRACE_MS;
  after.observe({ event: "agent.list", agents: [] });
  after.observe({ event: "agent.list", agents: [] });
  assert.deepEqual(readdirSync(routeDirectory), [], "every entry goes after the grace and two listings");
  assert.equal(existsSync(regular), false);
});

void test("a released route removes its settings file, and a gateway stop closes every lane's port and tunnel but keeps the rest for agents still running", posixOnly, async (context) => {
  const paths = scratch();
  const accepted = new Set<Socket>();
  const upstream = createServer((socket) => {
    accepted.add(socket);
    socket.once("data", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.on("data", (chunk: Buffer) => socket.write(chunk));
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  context.after(() => { for (const socket of accepted) socket.destroy(); upstream.close(); });
  const upstreamPort = (upstream.address() as AddressInfo).port;
  try {
    const route = routeFor(paths);
    const released = await route.launchArgs("claude", "w1:p1");
    assert.equal(released.accepted, true);
    const releasedFile = released.accepted ? released.flags[1] ?? "" : "";
    if (released.accepted) released.release?.();
    assert.equal(existsSync(releasedFile), false);

    const gateway = new ModelGateway({
      config: { mode: "gateway", relayUrl: "ws://127.0.0.1:1", clientKeyPath: paths.keyPath, claude: { port: upstreamPort, caCertPath: paths.caPath }, codex: { port: 18455 } },
      secret: "unused-secret",
      nodeId: "test-node",
      stateRoot: join(paths.root, "state"),
      claudeHome: paths.root,
      onDiagnostic: () => undefined,
    });
    const keptFlags = flagsOf(await gateway.route.launchArgs(null, "claude", "w1:p2"));
    const kept = keptFlags[1] ?? "";
    const ingress = Number(new URL(settingsEnv(keptFlags)["HTTPS_PROXY"] ?? "").port);
    const lane = createConnection({ host: "127.0.0.1", port: ingress });
    context.after(() => lane.destroy());
    lane.write("CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n");
    await once(lane, "data");
    assert.equal(existsSync(kept), true);
    await gateway.stop();
    lane.on("error", () => undefined);
    lane.write("ping");
    const tunnel = await new Promise((resolve) => { lane.once("close", () => resolve("closed")); lane.once("data", () => resolve("open")); });
    assert.equal(tunnel, "closed", "the open tunnel is closed at stop");
    const reopened = createConnection({ host: "127.0.0.1", port: ingress });
    const listener = await new Promise((resolve) => { reopened.once("connect", () => resolve("listening")); reopened.once("error", () => resolve("closed")); });
    reopened.destroy();
    assert.equal(listener, "closed", "the lane's ingress port is closed at stop");
    assert.equal(existsSync(kept), true, "the settings file stays for the replacement connector to reopen its port");
  } finally {
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test("a route directory replaced by a link is refused rather than written through", posixOnly, async () => {
  const paths = scratch();
  try {
    const elsewhere = join(paths.root, "elsewhere");
    mkdirSync(elsewhere, { mode: 0o755 });
    chmodSync(elsewhere, 0o755);
    mkdirSync(dirname(paths.routeDirectory), { recursive: true });
    symlinkSync(elsewhere, paths.routeDirectory);
    const refusal = await routeFor(paths).launchArgs("claude", "w1:p1");
    assert.deepEqual(refusal, { accepted: false, reason: "the claude launch route is unusable: route-target-unreadable" });
    assert.deepEqual(readdirSync(elsewhere), []);
    assert.equal(statSync(elsewhere).mode & 0o777, 0o755);
  } finally {
    rmSync(paths.root, { recursive: true, force: true });
  }
});

type PrivacyCalls = { files: string[]; directories: string[] };

function fakePrivacy(answers: Readonly<{ file: boolean; directory: boolean }>, calls: PrivacyCalls): WindowsPrivacy {
  return {
    fileIsPrivate: (path) => {
      calls.files.push(path);
      return Promise.resolve(answers.file);
    },
    makePrivateDirectory: (path) => {
      calls.directories.push(path);
      if (answers.directory) mkdirSync(path, { recursive: true });
      return Promise.resolve(answers.directory);
    },
    writePrivateFile: (target, text) => { writeFileSync(target, text, { flag: "wx" }); return Promise.resolve(true); },
  };
}

function windowsRoute(paths: Scratch, privacy: WindowsPrivacy): GatewayLaunchRoute {
  return new GatewayLaunchRoute({
    ports: { claude: 18456, codex: 18455 }, clientKeyPath: paths.keyPath, claudeCaCertPath: paths.caPath,
    routeDirectory: paths.routeDirectory, platform: "win32", windowsPrivacy: privacy, claudeHome: paths.root,
  });
}

void test("on Windows a key file whose ACL lets another account in refuses both routes", async (context) => {
  const paths = scratch(context);
  const calls: PrivacyCalls = { files: [], directories: [] };
  const route = windowsRoute(paths, fakePrivacy({ file: false, directory: true }, calls));
  await route.prepare();
  assert.deepEqual(route.report("codex"), { route: "unusable", reason: "gateway-key-unsafe" });
  assert.deepEqual(await route.launchArgs("codex", "w1:p1"), { accepted: false, reason: "the codex launch route is unusable: gateway-key-unsafe" });
  assert.deepEqual(await route.launchArgs("claude", "w1:p1"), { accepted: false, reason: "the claude launch route is unusable: gateway-key-unsafe" });
  assert.deepEqual(calls.files, [paths.keyPath]);
  assert.deepEqual(calls.directories, []);
});

void test("on Windows the Claude route is written only into a directory made private, and refused when that fails", async (context) => {
  const paths = scratch(context);
  const failing: PrivacyCalls = { files: [], directories: [] };
  const refused = await windowsRoute(paths, fakePrivacy({ file: true, directory: false }, failing)).launchArgs("claude", "w1:p1");
  assert.deepEqual(refused, { accepted: false, reason: "the claude launch route is unusable: route-target-unreadable" });
  assert.equal(existsSync(paths.routeDirectory), false);

  const calls: PrivacyCalls = { files: [], directories: [] };
  const route = windowsRoute(paths, fakePrivacy({ file: true, directory: true }, calls));
  const flags = flagsOf(await route.launchArgs("claude", "w1:p1"));
  const settings = JSON.parse(readFileSync(flags[1] ?? "", "utf8")) as { env: Record<string, unknown> };
  assert.equal(settings.env["ANTHROPIC_AUTH_TOKEN"], "cairn-gateway-placeholder");
  assert.equal(Object.hasOwn(settings.env, "IS_DEMO"), false);
  assert.equal((await route.launchArgs("claude", "w1:p2")).accepted, true);
  assert.deepEqual(calls.directories, [paths.routeDirectory]);
  rmSync(paths.routeDirectory, { recursive: true });
  assert.equal((await route.launchArgs("claude", "w1:p3")).accepted, true);
  assert.deepEqual(calls.directories, [paths.routeDirectory, paths.routeDirectory]);
});

void test("a missing gateway balancer refuses instead of using the local route", async () => {
  const paths = scratch();
  try {
    for (const missing of ["claude", "codex"] as const) {
      const gateway = new ModelGateway({
        config: {
          mode: "client", relayUrl: "ws://127.0.0.1:1", clientKeyPath: paths.keyPath,
          ...(missing === "claude" ? { codex: { port: 18455 } } : { claude: { port: 18456, caCertPath: paths.caPath } }),
        },
        secret: FLEET_SECRET, nodeId: "test-node", stateRoot: join(paths.root, "state"),
        onDiagnostic: () => undefined,
      });
      const result = await launchArgsWith(new LaunchRouteTable({}), gateway, missing, "w1:p1", 100, paths.files);
      assert.equal(result.accepted, false);
      if (!result.accepted) assert.match(result.reason, /rerun.*gateway.*install/iu);
    }
  } finally { rmSync(paths.root, { recursive: true, force: true }); }
});

void test("the managed route revision identifies the exact Claude settings snapshot", async context => {
  const paths = scratch(context);
  const table = new LaunchRouteTable({ claude: { label: "Billing route", settingsFile: paths.settingsPath } });
  const before = launchRoutesWith(table, undefined, true).claude;
  const settings = { env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:43111" } };
  writeFileSync(paths.settingsPath, JSON.stringify(settings));
  const current = launchRoutesWith(table, undefined, true).claude;
  assert.equal(current?.label, before?.label);
  assert.notEqual(current?.revision, before?.revision);
  const launch = await launchArgsWith(table, undefined, "claude", "w1:p1", 1000, paths.files,
    undefined, undefined, undefined, undefined, true);
  assert.ok(launch.accepted);
  assert.deepEqual(launch.managedRoute, current);
  assert.notEqual(launch.flags[1], paths.settingsPath);
  writeFileSync(paths.settingsPath, "{}");
  assert.deepEqual(JSON.parse(readFileSync(launch.flags[1]!, "utf8")), settings);
  launch.release?.();
});

void test("Gemini gateway admits only an open ingress with verified restore and writes private key-free settings", posixOnly, async context => {
  const paths = scratch(context);
  const configPath = join(paths.root, "herdr.toml");
  writeFileSync(configPath, "[session]\nresume_agents_on_restore = false\n");
  let clean = true;
  const restore = new HerdrRestoreGate(() => ({ configPath, executable: process.execPath, installConfigDirectory: paths.root }),
    (path) => Promise.resolve({ path }), () => Promise.resolve(clean));
  const options = { ports: { gemini: 18453 }, clientKeyPath: paths.keyPath, routeDirectory: paths.routeDirectory,
    geminiIngressPortPath: join(dirname(paths.routeDirectory), "gemini-port") };
  const route = new GatewayLaunchRoute({ ...options, geminiRestoreGate: restore });
  context.after(() => route.stop());
  assert.deepEqual(route.report("gemini"), { route: "unusable", reason: "route-target-unreadable" });
  assert.equal((await route.launchArgs("gemini", "pane")).accepted, false);
  assert.equal(existsSync(join(dirname(paths.routeDirectory), "agy-gateway-settings.json")), false);
  await route.startGeminiIngress();
  assert.deepEqual(route.report("gemini"), { route: "unusable", reason: "herdr-config-unverified" });
  restore.generationChanged(7);
  const launch = await route.launchArgs("gemini", "pane");
  assert.ok(launch.accepted && launch.childEnv !== undefined);
  assert.deepEqual(launch.childEnv, {
    set: { GOOGLE_GEMINI_BASE_URL: route.geminiBaseUrl, GEMINI_API_KEY: "cairn-gateway-placeholder",
      NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1" },
    unset: [
      "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "GOOGLE_API_KEY",
      "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_GENAI_USE_GCA", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT",
    ],
  });
  assert.match(launch.childEnv.set.GOOGLE_GEMINI_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+$/u);
  assert.notEqual(launch.childEnv.set.GOOGLE_GEMINI_BASE_URL, "http://127.0.0.1:18453");
  const settings = join(dirname(paths.routeDirectory), "agy-gateway-settings.json");
  assert.deepEqual(launch.flags, ["--no-server", "--settings", settings]);
  const text = readFileSync(settings, "utf8");
  assertHeliumSettings(text);
  assert.equal(statSync(settings).mode & 0o777, 0o600);
  assert.equal(JSON.stringify([launch, text]).includes(KEY), false);
  assert.deepEqual(route.report("muse"), { route: "configured", label: "Muse gateway" });
  const muse = await route.launchArgs("muse", "pane");
  assert.ok(muse.accepted && muse.muse !== undefined);
  const settingsFlags = ["-c", "telemetry.enabled=false", "-c", "tui.feedback_enabled=false", "-c", "tui.welcome_shown=true"];
  assert.deepEqual(muse.flags, ["--base-url", `${route.geminiBaseUrl}/v1`, ...settingsFlags]);
  assert.deepEqual(muse.muse.serveArgs,
    ["serve", "-c", `endpoint_transport={"base_url":"${route.geminiBaseUrl}/v1","auth":"bearer"}`, ...settingsFlags]);
  assert.deepEqual(muse.muse.env, { META_API_KEY: "cairn-gateway-placeholder", MUSE_NO_AUTO_UPDATE: "1",
    NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1" });
  assert.equal(JSON.stringify(muse).includes(KEY), false);
  assert.equal(await muse.verify?.(), undefined);
  writeFileSync(paths.keyPath, `${KEY}-replaced`);
  assert.equal(await muse.verify?.(), "Muse gateway route changed.");
  writeFileSync(paths.keyPath, KEY);
  assert.equal(await launch.verify(), undefined);
  clean = false;
  restore.generationChanged(8);
  // Test contract corrected because: a failed Herdr check does not say Herdr restores agents.
  assert.equal(await launch.verify(), "Herdr's restore setting could not be checked.");
  chmodSync(paths.keyPath, 0o644);
  assert.deepEqual(route.report("gemini"), { route: "unusable", reason: "gateway-key-unsafe" });
  chmodSync(paths.keyPath, 0o600);
  const elsewhere = new GatewayLaunchRoute({ ...options, platform: "freebsd" });
  assert.deepEqual(elsewhere.report("gemini"), { route: "unusable", reason: "gemini-marked-platform-unsupported" });
  assert.partialDeepStrictEqual(await elsewhere.launchArgs("gemini", "pane"),
    { accepted: false, startCause: "Gemini gateway needs macOS, Linux or Windows." });
});

void test("a Muse start with no Gemini port yet says the port is not ready, or that Herdr restores, and needs no agy", async (context) => {
  const paths = scratch(context);
  const configPath = join(paths.root, "herdr.toml");
  writeFileSync(configPath, "[session]\nresume_agents_on_restore = false\n");
  const restore = new HerdrRestoreGate(() => ({ configPath, executable: process.execPath, installConfigDirectory: paths.root }),
    (path) => Promise.resolve({ path }), () => Promise.resolve(true));
  restore.generationChanged(1);
  let held: string | undefined;
  const route = new GatewayLaunchRoute({ ports: { gemini: 18453 }, clientKeyPath: paths.keyPath, routeDirectory: paths.routeDirectory,
    geminiIngressPortPath: join(dirname(paths.routeDirectory), "gemini-port"), geminiRestoreGate: restore, held: () => held,
    ...(process.platform === "win32" ? { windowsPrivacy: fakePrivacy({ file: true, directory: true }, { files: [], directories: [] }) } : {}) });
  context.after(() => route.stop());
  assert.partialDeepStrictEqual(await route.launchArgs("muse", "pane"), { accepted: false, startCause: "Muse gateway port not ready." });
  await route.startGeminiIngress();
  const open = await route.launchArgs("muse", "pane");
  assert.ok(open.accepted && open.muse !== undefined);
  held = "new-machine runs the gateways.";
  assert.equal(await open.verify?.(), "Model gateway unreachable.");
  held = undefined;
  writeFileSync(configPath, "[session]\nresume_agents_on_restore = true\n");
  restore.generationChanged(2);
  assert.partialDeepStrictEqual(await route.launchArgs("muse", "pane"), { accepted: false, startCause: "Herdr still restores agents itself." });
});

type GeminiMachine = Readonly<{ platform?: NodeJS.Platform; registered?: string | undefined; onboarding?: string;
  keyMissing?: true; portClosed?: true; restores?: true }>;

async function geminiMachine(context: TestContext, machine: GeminiMachine) {
  const paths = scratch(context);
  const cache = join(paths.root, ".gemini", "antigravity-cli", "cache");
  mkdirSync(cache, { recursive: true });
  if (machine.onboarding !== "") writeFileSync(join(cache, "onboarding.json"), machine.onboarding ?? '{"onboardingComplete":true}');
  const registered = "registered" in machine ? machine.registered : "/bin/agy";
  const route = new GatewayLaunchRoute({
    platform: machine.platform ?? "linux", ports: { gemini: 18453 }, clientKeyPath: paths.keyPath, routeDirectory: paths.routeDirectory,
    geminiIngressPortPath: join(paths.root, "gemini-port"),
    readKey: () => machine.keyMissing ? { kind: "unusable", reason: "gateway-key-missing" }
      : { kind: "read", key: KEY, identity: "fixture" },
    agyProblem: () => agyProblem(registered, paths.root, () => undefined),
    geminiRestoreGate: { report: () => undefined,
      restoring: machine.restores === true,
      verify: () => Promise.resolve(machine.restores ? "herdr-native-restore-unverified" : undefined) } as never,
  });
  context.after(() => route.stop());
  if (!machine.portClosed) await route.startGeminiIngress();
  return route;
}

void test("the reported Gemini route names what is wrong with agy, as the start would", async context => {
  for (const [machine, reason] of [[{ registered: undefined }, "agy-unregistered"], [{ onboarding: "" }, "agy-never-opened"]] as const) {
    const route = await geminiMachine(context, machine);
    assert.deepEqual(route.report("gemini"), { route: "unusable", reason });
  }
});

void test("each reason this machine refuses a Gemini gateway start has its own cause", async context => {
  for (const [name, machine, expected] of [
    ["another system", { platform: "freebsd" }, { startCause: "Gemini gateway needs macOS, Linux or Windows." }],
    ["agy path", { registered: undefined }, { startCause: "agy path is not registered." }],
    ["no first-run file", { onboarding: "" }, { code: "gemini-never-opened" }],
    ["first run unfinished", { onboarding: '{"onboardingComplete":false}' }, { code: "gemini-never-opened" }],
    ["no key", { keyMissing: true }, { startCause: "Gateway key missing." }],
    ["port closed", { portClosed: true }, { startCause: "Gemini gateway port not ready." }],
    ["Herdr restores", { restores: true }, { startCause: "Herdr still restores agents itself." }],
  ] as const) {
    const route = await geminiMachine(context, machine);
    assert.partialDeepStrictEqual(await route.geminiLocalRefusal(), { accepted: false, ...expected }, name);
  }
  assert.equal(await (await geminiMachine(context, {})).geminiLocalRefusal(), undefined);
  assert.equal(await (await geminiMachine(context, { onboarding: "not json" })).geminiLocalRefusal(), undefined);
});

void test("Herdr is said to restore agents only when its config does", async context => {
  for (const [name, restores, checks, backup, sentence] of [
    ["restore on", true, true, false, "Herdr still restores agents itself."],
    ["check failed", false, false, false, "Herdr's restore setting could not be checked."],
    ["upgrade backup open", false, true, true, "Herdr's restore setting could not be checked."],
  ] as const) {
    const paths = scratch(context);
    const configPath = join(paths.root, "herdr.toml");
    writeFileSync(configPath, `[session]\nresume_agents_on_restore = ${String(restores)}\n`);
    if (backup) writeFileSync(join(paths.root, "config.toml.cairn-member-restore.json"), "{}");
    const gate = new HerdrRestoreGate(() => ({ configPath, executable: process.execPath, installConfigDirectory: paths.root }),
      path => Promise.resolve({ path }), () => Promise.resolve(checks));
    gate.generationChanged(1);
    const route = new GatewayLaunchRoute({ platform: "linux", ports: { gemini: 18453 }, clientKeyPath: paths.keyPath,
      routeDirectory: paths.routeDirectory, geminiRestoreGate: gate, readKey: () => ({ kind: "read", key: KEY, identity: "fixture" }) });
    assert.partialDeepStrictEqual(await route.geminiLocalRefusal(), { startCause: sentence }, name);
  }
});

void test("an offline gateway does not hide that Herdr still restores agents", async context => {
  const route = await geminiMachine(context, { restores: true });
  const probes: string[] = [];
  const outcome = await launchArgsWith(new LaunchRouteTable(undefined), { route,
    probe: kind => { probes.push(kind); return Promise.resolve({ reachable: false, hop: "relay", detail: "offline" }); } },
  "gemini", "pane", 1_000, scratch(context).files, undefined, undefined, undefined, undefined, undefined, true);
  assert.partialDeepStrictEqual(outcome, { accepted: false, startCause: "Herdr still restores agents itself.", geminiGateway: true });
  assert.deepEqual(probes, []);
});

void test("a gateway that does not serve Gemini is named, and one that is down is not", async context => {
  const route = await geminiMachine(context, {});
  for (const [detail, startCause] of [["Gemini has no upstream credential", "Gemini is not served by the gateway."],
    ["offline", "Model gateway unreachable."]] as const) {
    const outcome = await launchArgsWith(new LaunchRouteTable(undefined), { route,
      probe: () => Promise.resolve({ reachable: false, hop: "balancer", detail }) },
    "gemini", "pane", 1_000, scratch(context).files, undefined, undefined, undefined, undefined, undefined, true);
    assert.equal(outcome.accepted ? "accepted" : outcome.startCause, startCause, detail);
  }
});

void test("a Gemini start waits for the port only within its budget", async () => {
  let expire: (() => void) | undefined;
  const ready = Promise.withResolvers<void>();
  const gateway = { route: {}, geminiReady: ready.promise,
    options: { clock: { now: () => 0, setTimeout: (run: () => void) => { expire = run; return 1; }, clearTimeout: () => undefined } } };
  const waited: string[] = [];
  const wait = (name: string, budget: number) => ModelGateway.prototype.waitForGeminiPort.call(gateway as never, budget)
    .then(() => { waited.push(name); });
  await wait("no budget", 0);
  const expiring = wait("budget spent", 500);
  expire!();
  await expiring;
  const opening = wait("port opened", 500);
  ready.resolve();
  await opening;
  assert.deepEqual(waited, ["no budget", "budget spent", "port opened"]);
  // The paid model question waits the same way before it asks.
  const later = Promise.withResolvers<void>();
  const waiting = Object.assign(Object.create(ModelGateway.prototype) as object, gateway, { geminiReady: later.promise,
    route: { readPaidModel: () => Promise.resolve(waited.push("asked")) } }) as unknown as ModelGateway;
  const asking = waiting.readPaidModel("work", "gpt-5.5", 500, new AbortController().signal);
  waited.push("before the port opened");
  later.resolve();
  await asking;
  assert.deepEqual(waited.slice(-2), ["before the port opened", "asked"]);
});

function windowsSettingsFiles(paths: Scratch, privacy: WindowsPrivacy): ClaudeSettingsFiles {
  return new ClaudeSettingsFiles({ routeDirectory: join(paths.root, "state", "claude-settings"), platform: "win32", windowsPrivacy: privacy });
}

function pinnedOutcome(outcome: Awaited<ReturnType<ClaudeSettingsFiles["launch"]>>): { path: string; verify: () => void } {
  if (!outcome.accepted || outcome.verifySettings === undefined || outcome.flags[1] === undefined) throw new Error("expected a pinned outcome");
  return { path: outcome.flags[1], verify: outcome.verifySettings };
}

void test("on Windows a pinned settings file passes verification after its ACL check, and fails once edited", async (context) => {
  const paths = scratch(context);
  const calls: PrivacyCalls = { files: [], directories: [] };
  const { path, verify } = pinnedOutcome(await windowsSettingsFiles(paths, fakePrivacy({ file: true, directory: true }, calls)).launch("w1:p1", { tui: "default" }, true));
  assert.deepEqual(calls.files, [path]);
  assert.doesNotThrow(verify);
  writeFileSync(path, `${JSON.stringify({ tui: "fullscreen" })}\n`);
  assert.throws(verify, /Claude launch settings changed/u);
});

void test("on Windows a pinned settings file replaced by another file with the same bytes fails verification", async (context) => {
  const paths = scratch(context);
  const { path, verify } = pinnedOutcome(await windowsSettingsFiles(paths, fakePrivacy({ file: true, directory: true }, { files: [], directories: [] }))
    .launch("w1:p1", { tui: "default" }, true));
  const bytes = readFileSync(path);
  writeFileSync(`${path}.swap`, bytes);
  rmSync(path);
  renameSync(`${path}.swap`, path);
  assert.throws(verify, /Claude launch settings changed/u);
});

void test("on Windows a pinned settings file with a second hard link fails verification", async (context) => {
  const paths = scratch(context);
  const { path, verify } = pinnedOutcome(await windowsSettingsFiles(paths, fakePrivacy({ file: true, directory: true }, { files: [], directories: [] }))
    .launch("w1:p1", { tui: "default" }, true));
  linkSync(path, join(paths.root, "second-link.json"));
  assert.throws(verify, /Claude launch settings changed/u);
});

void test("on Windows a pinned settings file whose ACL lets another account in is refused and removed", async (context) => {
  const paths = scratch(context);
  const calls: PrivacyCalls = { files: [], directories: [] };
  const refusal = await windowsSettingsFiles(paths, fakePrivacy({ file: false, directory: true }, calls)).launch("w1:p1", { tui: "default" }, true);
  assert.deepEqual(refusal, { accepted: false, reason: "Claude settings file is not private" });
  assert.equal(calls.files.length, 1);
  assert.deepEqual(readdirSync(join(paths.root, "state", "claude-settings")), []);
});

void test("on Windows the gateway route refuses a pinned Claude launch whose settings file fails its ACL check", async (context) => {
  const paths = scratch(context);
  let settingsChecks = 0;
  const privacy: WindowsPrivacy = {
    fileIsPrivate: (path) => Promise.resolve(path === paths.keyPath || (settingsChecks++, false)),
    makePrivateDirectory: (path) => {
      mkdirSync(path, { recursive: true });
      return Promise.resolve(true);
    },
    writePrivateFile: (target, text) => { writeFileSync(target, text, { flag: "wx" }); return Promise.resolve(true); },
  };
  const route = windowsRoute(paths, privacy);
  await route.prepare();
  context.after(() => route.stop());
  assert.deepEqual(await route.launchArgs("claude", "w1:p1", undefined, {}),
    { accepted: false, reason: "the claude launch route is unusable: route-target-unreadable" });
  assert.equal(settingsChecks, 1);
  assert.deepEqual(readdirSync(paths.routeDirectory), []);
});

void test("on a real Windows host a pinned settings file in the private directory passes verification", { skip: process.platform === "win32" ? false : "needs Windows ACLs" }, async (context) => {
  const paths = scratch(context);
  const outcome = await paths.files.launch("w1:p1", { tui: "default" }, true);
  const { verify } = pinnedOutcome(outcome);
  assert.doesNotThrow(verify);
  if (outcome.accepted) outcome.release?.();
});

const MIB = 1024 * 1024;
const HANG = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };

function codexHead(framing: string, path = `${CODEX_PATH}/responses`): string {
  return `POST ${path} HTTP/1.1\r\nHost: x\r\n${framing}\r\n\r\n`;
}

/** One lane against a Codex ingress, with the ingress's own end of it to show what it had read when it closed. */
async function codexLane(context: TestContext, upstreamPort: number, key = KEY) {
  const clock = new StepClock();
  const ingress = await openLaneIngress({ protocol: "codex", upstreamPort, readKey: () => key || undefined, clock });
  context.after(ingress.close);
  const accepted = Promise.withResolvers<Socket>();
  const observe = (message: unknown): void => {
    const { socket } = message as { socket: Socket };
    if (socket.localPort === ingress.port) accepted.resolve(socket);
  };
  channel("net.server.socket").subscribe(observe);
  context.after(() => { channel("net.server.socket").unsubscribe(observe); });
  // Half open, so that the lane never closes first and only the ingress decides when to stop.
  const lane = createConnection({ host: "127.0.0.1", port: ingress.port, allowHalfOpen: true });
  context.after(() => { lane.destroy(); });
  const seen: { reply: string; error: string | undefined } = { reply: "", error: undefined };
  lane.on("error", (error: NodeJS.ErrnoException) => { seen.error = error.code; });
  lane.on("data", (chunk: Buffer) => { seen.reply += chunk.toString("latin1"); });
  const laneClosed = new Promise<void>((resolve) => { lane.once("close", () => resolve()); });
  const socket = await accepted.promise;
  const ingressClosed = new Promise<number>((resolve) => { socket.once("close", () => resolve(socket.bytesRead)); });
  const replied = (text: string): Promise<void> => until(() => seen.reply.includes(text) || lane.readableEnded || lane.closed, context.signal);
  return { clock, lane, seen, socket, replied, ingressClosed, laneClosed };
}

void test("a refused Codex request is answered while its upload still runs, and the ingress closes only after reading it", HANG, async (context) => {
  const rows: unknown[] = [];
  const unreachable = await freePort();
  const whole = Buffer.alloc(MIB);
  const chunked = Buffer.from(`${MIB.toString(16)}\r\n${"x".repeat(MIB)}\r\n0\r\n\r\n`);
  for (const [label, key, head, body] of [
    ["no key", "", codexHead(`Content-Length: ${MIB}`), whole],
    ["other path", KEY, codexHead(`Content-Length: ${MIB}`, "/v1/models"), whole],
    ["upstream unreachable", KEY, codexHead(`Content-Length: ${MIB}`), whole],
    ["no key, chunked", "", codexHead("Transfer-Encoding: chunked"), chunked],
  ] as const) {
    const { lane, seen, replied, ingressClosed, laneClosed } = await codexLane(context, unreachable, key);
    lane.write(head);
    lane.write(body.subarray(0, MIB / 2));
    await replied("\r\n\r\n");
    lane.end(body.subarray(MIB / 2));
    const read = await ingressClosed;
    await laneClosed;
    rows.push([label, seen.reply.slice(9, 12), read - head.length === body.length, seen.error]);
  }
  assert.deepEqual(rows, [
    ["no key", "503", true, undefined], ["other path", "403", true, undefined],
    ["upstream unreachable", "502", true, undefined], ["no key, chunked", "503", true, undefined],
  ]);
});

void test("a refused upload that stalls is cut ten seconds after the refusal", HANG, async (context) => {
  const { clock, lane, socket, replied, ingressClosed } = await codexLane(context, 9, "");
  lane.write(codexHead(`Content-Length: ${MIB}`));
  lane.write(Buffer.alloc(MIB / 2));
  await replied("\r\n\r\n");
  await until(() => clock.pending() > 0 || socket.destroyed, context.signal);
  clock.advance(9_999);
  assert.equal(socket.destroyed, false, "still reading just before the limit");
  clock.advance(1);
  assert.equal(socket.destroyed, true);
  await ingressClosed;
});

void test("a valid Codex upload just under the body limit is not cut by an early reply, running or ended", HANG, async (context) => {
  const size = GEMINI_BODY_LIMIT - 64;
  const rows: unknown[] = [];
  for (const [label, endsEarly] of [["reply still running", false], ["reply ended", true]] as const) {
    const head = codexHead(`Content-Length: ${size}`);
    let received = "";
    let length = 0;
    const uploadEnded = Promise.withResolvers<void>();
    const upstream = createServer({ allowHalfOpen: true }, (socket) => {
      context.after(() => { socket.destroy(); });
      socket.once("close", () => { uploadEnded.resolve(); });
      socket.once("end", () => { uploadEnded.resolve(); });
      socket.once("data", () => {
        socket.write("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nfirst, ");
        if (endsEarly) socket.end("then the rest");
      });
      socket.on("data", (chunk: Buffer) => {
        if (!received.includes("\r\n\r\n")) received += chunk.toString("latin1");
        length += chunk.length;
        const headEnd = received.indexOf("\r\n\r\n");
        if (!endsEarly && headEnd >= 0 && length === headEnd + 4 + size) socket.end("then the rest");
      });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    context.after(() => { upstream.close(); });
    const { lane, seen, replied, laneClosed } = await codexLane(context, (upstream.address() as AddressInfo).port);
    lane.write(head);
    lane.write(Buffer.alloc(size / 2));
    await replied(endsEarly ? "then the rest" : "first, ");
    if (endsEarly) await until(() => lane.readableEnded || seen.error !== undefined, context.signal);
    lane.end(Buffer.alloc(size / 2));
    // The upstream sees the end of the upload whether the ingress passed all of it on or cut it.
    await uploadEnded.promise;
    await laneClosed;
    rows.push([label, seen.reply.split("\r\n\r\n")[1], length - received.indexOf("\r\n\r\n") - 4 === size, seen.error]);
  }
  assert.deepEqual(rows, [
    ["reply still running", "first, then the rest", true, undefined],
    ["reply ended", "first, then the rest", true, undefined],
  ]);
});

void test("a refused upload past the body limit is closed without waiting for the time limit", HANG, async (context) => {
  const chunked = Buffer.concat([Buffer.from(`${(GEMINI_BODY_LIMIT + 4 * MIB).toString(16)}\r\n`), Buffer.alloc(GEMINI_BODY_LIMIT + 2 * MIB)]);
  const declared = `Content-Length: ${64 * MIB}`;
  const rows: unknown[] = [];
  // Past the limit the ingress closes with bytes unread, so no row promises the lane its reply.
  for (const [label, framing, body, readsReplyFirst] of [
    ["chunked, sent with the refusal", "Transfer-Encoding: chunked", chunked, false],
    ["declared, sent with the refusal", declared, Buffer.alloc(24 * MIB), false],
    ["chunked, sent after the refusal", "Transfer-Encoding: chunked", chunked, true],
    ["declared, nothing sent", declared, Buffer.alloc(0), true],
  ] as const) {
    const { lane, replied, ingressClosed } = await codexLane(context, 9, "");
    lane.write(codexHead(framing));
    if (readsReplyFirst) await replied("\r\n\r\n");
    lane.write(body);
    const read = await ingressClosed;
    rows.push([label, read > GEMINI_BODY_LIMIT ? "read to the limit" : read < 8 * MIB ? "not waited for" : read]);
  }
  assert.deepEqual(rows, [
    ["chunked, sent with the refusal", "read to the limit"], ["declared, sent with the refusal", "not waited for"],
    ["chunked, sent after the refusal", "read to the limit"], ["declared, nothing sent", "not waited for"],
  ]);
});

function claudeGateway(paths: Scratch, upstreamPort: number, diagnostics: string[] = []): ModelGateway {
  return new ModelGateway({
    secret: FLEET_SECRET, nodeId: "test-node", stateRoot: join(paths.root, "state"), claudeHome: paths.root,
    onDiagnostic: (line) => { diagnostics.push(line); },
    config: { mode: "gateway", relayUrl: "ws://127.0.0.1:9", clientKeyPath: paths.keyPath, claude: { port: upstreamPort, caCertPath: paths.caPath } },
  });
}

const MODEL_CONNECT = "CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n";
const claudePortFile = (paths: Scratch): string => join(paths.root, "state", "claude-ingress-port");
const claudePort = (paths: Scratch): number => Number(readFileSync(claudePortFile(paths), "utf8").trim());

void test("the connector's Claude port adds the key to a model tunnel and its file names it", posixOnly, async (context) => {
  const paths = scratch(context);
  const upstream = await recordingUpstream(context);
  const gateway = claudeGateway(paths, upstream.port);
  context.after(() => gateway.stop());
  await gateway.start();
  assert.equal(statSync(claudePortFile(paths)).mode & 0o777, 0o600);
  const port = claudePort(paths);
  assert.match(await exchange(port, MODEL_CONNECT), /^HTTP\/1\.1 200 /u);
  assert.equal(upstream.heads[0]?.includes(`Proxy-Authorization: Bearer ${KEY}\r\n`), true, "upstream sees the connector's key");
  await gateway.stop();
  await assert.rejects(exchange(port, MODEL_CONNECT), { code: "ECONNREFUSED" });
});

void test("the Claude port comes back on the same number after a restart", posixOnly, async (context) => {
  const paths = scratch(context);
  const first = claudeGateway(paths, 18456);
  await first.start();
  const before = claudePort(paths);
  await first.stop();
  const second = claudeGateway(paths, 18456);
  context.after(() => second.stop());
  await second.start();
  assert.equal(claudePort(paths), before);
  assert.match(await exchange(before, "not a request\r\n\r\n"), /^HTTP\/1\.1 400 /u, "the saved number is listening");
});

void test("a port file that cannot be written closes the listener and lanes still start", posixOnly, async (context) => {
  const paths = scratch(context);
  const diagnostics: string[] = [];
  mkdirSync(claudePortFile(paths), { recursive: true });
  // eslint-disable-next-line @typescript-eslint/unbound-method -- applied below with the server as its own this.
  const listen = Server.prototype.listen;
  const servers: Server[] = [];
  context.mock.method(Server.prototype, "listen", function (this: Server, ...args: Parameters<Server["listen"]>) {
    servers.push(this);
    return listen.apply(this, args);
  });
  const gateway = claudeGateway(paths, 18456, diagnostics);
  context.after(() => gateway.stop());
  await gateway.start();
  assert.equal(diagnostics.filter((line) => line.includes("Claude port for programs started by hand is unavailable")).length, 1);
  assert.deepEqual(servers.map((server) => server.listening), [false], "the one listener opened was closed again");
  const lane = await gateway.route.launchArgs(null, "claude", "w1:p1");
  context.after(() => { if (lane.accepted) lane.release?.(); });
  assert.equal(lane.accepted, true);
});

/** A state folder whose Claude port file is left from an earlier start. */
function leftPortFile(context: TestContext, text = "18999\n"): Scratch {
  const paths = scratch(context);
  mkdirSync(join(paths.root, "state"), { recursive: true });
  writeFileSync(claudePortFile(paths), text, { mode: 0o600 });
  return paths;
}

void test("a start with Claude taken out of the gateway removes the Claude port file", posixOnly, (context) => {
  const paths = leftPortFile(context);
  dropClaudePortWithoutClaude({}, join(paths.root, "state"), () => undefined);
  assert.equal(existsSync(claudePortFile(paths)), false);
});

void test("a start with no gateway removes the Claude port file", posixOnly, (context) => {
  const paths = leftPortFile(context);
  dropClaudePortWithoutClaude(undefined, join(paths.root, "state"), () => undefined);
  assert.equal(existsSync(claudePortFile(paths)), false);
});

void test("a failed Claude port opening removes the saved port file", posixOnly, async (context) => {
  const paths = leftPortFile(context);
  context.mock.method(Server.prototype, "listen", function (this: Server) {
    process.nextTick(() => this.emit("error", Object.assign(new Error("listen refused"), { code: "EADDRINUSE" })));
    return this;
  });
  const gateway = claudeGateway(paths, 18456);
  context.after(() => gateway.stop());
  await gateway.start();
  assert.equal(existsSync(claudePortFile(paths)), false);
});

void test("a Claude port file that cannot be removed is one line and a missing one is none", posixOnly, (context) => {
  const paths = scratch(context);
  const lines: string[] = [];
  const start = () => dropClaudePortWithoutClaude(undefined, join(paths.root, "state"), (line) => { lines.push(line); });
  start();
  assert.deepEqual(lines, [], "a missing file");
  mkdirSync(claudePortFile(paths), { recursive: true });
  start();
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /the Claude port file could not be removed/u);
});

void test("only a plain port number in a regular file is taken back", posixOnly, async (context) => {
  const saved = await freePort();
  const rows: ReadonlyArray<Readonly<{ name: string; text: string; link?: true; reused: boolean }>> = [
    { name: "CRLF", text: `${String(saved)}\r\n`, reused: true },
    { name: "a symlink", text: `${String(saved)}\n`, link: true, reused: false },
    { name: "a leading zero", text: `0${String(saved)}\n`, reused: false },
    { name: "past the last port", text: "70000\n", reused: false },
  ];
  for (const row of rows) {
    const paths = leftPortFile(context, row.text);
    if (row.link === true) {
      const target = join(paths.root, "elsewhere");
      renameSync(claudePortFile(paths), target);
      symlinkSync(target, claudePortFile(paths));
    }
    const diagnostics: string[] = [];
    // A refused row holds the saved port, so the system cannot hand it out by chance, and taking it back says so.
    const holder = row.reused ? undefined : createServer().listen(saved, "127.0.0.1");
    context.after(() => holder?.close());
    if (holder !== undefined) await once(holder, "listening");
    const gateway = claudeGateway(paths, 18456, diagnostics);
    context.after(() => gateway.stop());
    await gateway.start();
    assert.deepEqual([claudePort(paths) === saved, diagnostics], [row.reused, []], row.name);
    holder?.close();
    await gateway.stop();
  }
});

/** A row for the agent launched in `launchPane`, listed under `paneId` as Herdr lists it after a move. */
function movedAgent(launchPane: string, paneId: string, more: Readonly<Partial<RawAgentSnapshot>> = {}): RawAgentSnapshot {
  return { ...agentIn(launchPane), pane_id: paneId, ...more };
}

/** A launched, settled and listed gateway Claude past the read grace, so two misses remove it. */
async function listedLane(context: TestContext) {
  const paths = scratch(context);
  let nowMs = 1_000_000;
  const connector = () => {
    const route = routeFor(paths, undefined, undefined, () => nowMs);
    context.after(() => route.stop());
    return route;
  };
  const route = connector();
  const outcome = await route.launchArgs("claude", "w1:p1");
  const file = flagsOf(outcome)[1] ?? "";
  if (outcome.accepted) outcome.settle?.();
  route.observe({ event: "agent.list", agents: [agentIn("w1:p1")] });
  nowMs += READ_GRACE_MS;
  const port = Number(new URL((JSON.parse(readFileSync(file, "utf8")) as { env: { HTTPS_PROXY: string } }).env.HTTPS_PROXY).port);
  const passGrace = () => { nowMs += READ_GRACE_MS; };
  return { paths, route, file, port, connector, passGrace };
}

function listTwice(route: ClaudeSettingsFiles, ...agents: RawAgentSnapshot[]): void {
  route.observe({ event: "agent.list", agents });
  route.observe({ event: "agent.list", agents });
}

async function assertListening(port: number): Promise<void> {
  const socket = createConnection(port, "127.0.0.1");
  await once(socket, "connect");
  socket.destroy();
}

async function assertRemoved(lane: Awaited<ReturnType<typeof listedLane>>): Promise<void> {
  assert.deepEqual(readdirSync(lane.paths.routeDirectory), []);
  await assert.rejects(once(createConnection(lane.port, "127.0.0.1"), "connect"), { code: "ECONNREFUSED" });
}

void test("a moved pane keeps its Claude's settings file and port, through a second move", posixOnly, async (context) => {
  const lane = await listedLane(context);
  listTwice(lane.route, movedAgent("w1:p1", "w2:p1"));
  listTwice(lane.route, movedAgent("w1:p1", "w3:p1"));
  assert.equal(existsSync(lane.file), true);
  await assertListening(lane.port);
});

void test("a restarted connector finds a Claude that moved before or after the restart", posixOnly, async (context) => {
  const lane = await listedLane(context);
  listTwice(lane.route, movedAgent("w1:p1", "w2:p1"));
  lane.route.stop();
  const after = lane.connector();
  after.recover();
  await after.prepare();
  lane.passGrace();
  listTwice(after, movedAgent("w1:p1", "w2:p1"));
  listTwice(after, movedAgent("w1:p1", "w3:p1"));
  assert.equal(existsSync(lane.file), true);
  await assertListening(lane.port);
});

void test("a moved Claude that ends loses its file and port", posixOnly, async (context) => {
  const lane = await listedLane(context);
  listTwice(lane.route, movedAgent("w1:p1", "w2:p1"));
  listTwice(lane.route);
  await assertRemoved(lane);
});

void test("closing a moved pane removes its file and port at once", posixOnly, async (context) => {
  const lane = await listedLane(context);
  lane.route.observe({ event: "agent.list", agents: [movedAgent("w1:p1", "w2:p1")] });
  lane.route.observe({ event: "pane.closed", data: { pane_id: "w2:p1", workspace_id: "w2" } });
  await assertRemoved(lane);
});

void test("another agent in the old pane ID does not keep a gone Claude's file", posixOnly, async (context) => {
  const lane = await listedLane(context);
  listTwice(lane.route, movedAgent("w9:p9", "w1:p1"), movedAgent("w1:p1", "w2:p1"));
  listTwice(lane.route, movedAgent("w9:p9", "w1:p1"));
  await assertRemoved(lane);
});

const sessionRow = (value: string): Partial<RawAgentSnapshot> => ({ agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value } });
const HANDOFF = { terminal_id: "terminal-after-handoff" };

void test("a Herdr handoff, which gives the pane a new terminal, keeps a file while no other session is reported", posixOnly, async (context) => {
  for (const [known, listed] of [["session-1", "session-1"], ["session-1", undefined], [undefined, undefined], [undefined, "session-1"]]) {
    const lane = await listedLane(context);
    lane.route.observe({ event: "agent.list", agents: [movedAgent("w1:p1", "w1:p1", known === undefined ? {} : sessionRow(known))] });
    const row = movedAgent("w1:p1", "w1:p1", { ...HANDOFF, ...(listed === undefined ? {} : sessionRow(listed)) });
    listTwice(lane.route, row);
    listTwice(lane.route, row);
    assert.equal(existsSync(lane.file), true, `saved ${String(known)}, listed ${String(listed)}`);
  }
});

void test("another session in the pane's new terminal does not keep the file", posixOnly, async (context) => {
  const lane = await listedLane(context);
  lane.route.observe({ event: "agent.list", agents: [movedAgent("w1:p1", "w1:p1", sessionRow("session-1"))] });
  listTwice(lane.route, movedAgent("w1:p1", "w1:p1", { ...HANDOFF, ...sessionRow("session-2") }));
  await assertRemoved(lane);
});

void test("a handoff while the connector is down, after a move, leaves the file in the moved pane", posixOnly, async (context) => {
  const lane = await listedLane(context);
  listTwice(lane.route, movedAgent("w1:p1", "w2:p1"));
  lane.route.stop();
  const after = lane.connector();
  after.recover();
  await after.prepare();
  lane.passGrace();
  listTwice(after, movedAgent("w1:p1", "w2:p1", HANDOFF));
  assert.equal(existsSync(lane.file), true);
  await assertListening(lane.port);
});

/** A settled Claude in w1:p1 with no gateway port, and what its files said. */
async function listedFile(context: TestContext) {
  const paths = scratch(context);
  const routeDirectory = join(paths.root, "state", "claude-settings");
  const said: string[] = [];
  const files = () => new ClaudeSettingsFiles({ routeDirectory, onDiagnostic: (message) => said.push(message) });
  const first = files();
  const outcome = await first.launch("w1:p1", {});
  const file = flagsOf(outcome)[1] ?? "";
  if (outcome.accepted) outcome.settle?.();
  return { routeDirectory, said, files, first, file, record: `${file}.agent` };
}

void test("a damaged record is said, and the file is found by the pane in its name", posixOnly, async (context) => {
  const lane = await listedFile(context);
  writeFileSync(lane.record, "{");
  const after = lane.files();
  after.recover();
  assert.equal(lane.said.length, 1);
  assert.match(lane.said[0]!, /saved terminal could not be read/u);
  listTwice(after, agentIn("w1:p1"));
  assert.equal(existsSync(lane.file), true);
  assert.equal((JSON.parse(readFileSync(lane.record, "utf8")) as { paneId: string }).paneId, "w1:p1");
});

void test("a record that could not be written is written on a later list, and the cause is said once", posixOnly, async (context) => {
  const lane = await listedFile(context);
  mkdirSync(lane.record);
  listTwice(lane.first, agentIn("w1:p1"));
  assert.equal(lane.said.length, 1);
  assert.match(lane.said[0]!, /could not be saved/u);
  rmSync(lane.record, { recursive: true });
  lane.first.observe({ event: "agent.list", agents: [agentIn("w1:p1")] });
  assert.equal((JSON.parse(readFileSync(lane.record, "utf8")) as { terminalId: string }).terminalId, "terminal-w1:p1");
});

void test("a record whose settings file is gone is removed at the next connector run", posixOnly, async (context) => {
  const lane = await listedFile(context);
  listTwice(lane.first, agentIn("w1:p1"));
  rmSync(lane.file);
  lane.files().recover();
  assert.deepEqual(readdirSync(lane.routeDirectory), []);
});

const TUNNEL = "CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n";
const portOf = (flags: readonly string[]) => Number(new URL(settingsEnv(flags)["HTTPS_PROXY"] ?? "").port);

function paidRoute(context: TestContext, paths: Scratch, upstreamPort: number, clock?: StepClock) {
  const options = { ports: { claude: upstreamPort }, clientKeyPath: paths.keyPath, claudeCaCertPath: paths.caPath,
    claudeHome: paths.root, routeDirectory: paths.routeDirectory, paidConversationsPath: paidConversationsPath(paths.root),
    windowsPrivacy: fakePrivacy({ file: true, directory: true }, { files: [], directories: [] }), ...(clock === undefined ? {} : { clock }) };
  return () => {
    const route = new GatewayLaunchRoute(options);
    context.after(() => route.stop());
    return route;
  };
}

async function runHook(program: string, args: readonly string[], input: Readonly<Record<string, string>>) {
  // Notes each write reaching the disk in the order the program makes it.
  const worker = new Worker(`
    const fs = require("node:fs"), { basename } = require("node:path"), { parentPort, workerData } = require("node:worker_threads");
    const names = new Map(), note = (name, act) => { parentPort.postMessage(name); return act(); };
    const { openSync, fsyncSync, renameSync, writeFileSync, writeSync } = fs;
    fs.openSync = (path, ...rest) => { const descriptor = openSync(path, ...rest); names.set(descriptor, basename(String(path))); return descriptor; };
    fs.fsyncSync = (descriptor) => note("fsync " + names.get(descriptor), () => fsyncSync(descriptor));
    fs.renameSync = (from, to) => note("rename " + basename(to), () => renameSync(from, to));
    fs.writeFileSync = (path, ...rest) => path === process.argv[4] ? note("marker", () => writeFileSync(path, ...rest)) : writeFileSync(path, ...rest);
    fs.writeSync = (descriptor, text, ...rest) => descriptor > 2 ? writeSync(descriptor, text, ...rest)
      : (descriptor === 1 ? process.stdout : process.stderr).write(text);
    require("node:module").syncBuiltinESMExports();
    import(workerData);`, { eval: true, workerData: pathToFileURL(program).href, argv: [...args], stdin: true, stdout: true, stderr: true });
  let said = "", answered = "";
  const writes: string[] = [];
  worker.on("message", (name: string) => writes.push(name));
  worker.stdout.on("data", (chunk: Buffer) => { answered += chunk.toString("utf8"); });
  worker.stderr.on("data", (chunk: Buffer) => { said += chunk.toString("utf8"); });
  worker.stdin?.end(JSON.stringify(input));
  const [code] = await once(worker, "exit") as [number];
  if (answered !== "") {
    const { decision, reason } = JSON.parse(answered) as { decision: string; reason: string };
    assert.equal(decision, "block");
    said += `${reason}\n`;
  }
  return { code, said, blocked: answered !== "", writes };
}

void test("a paid lane's settings hook every way a prompt is sent and keep that hook on, and a subscription lane's have none", async (context) => {
  const paths = scratch(context);
  const route = paidRoute(context, paths, 18456)();
  const paid = await route.launchArgs("work", "claude", "w1:p1");
  const plain = await route.launchArgs(null, "claude", "w1:p2");
  assert.ok(paid.accepted && plain.accepted);
  type Hook = { command: string; timeout: number; onFailure: string };
  const settings = (flags: readonly string[]) => JSON.parse(readFileSync(flags[1] ?? "", "utf8")) as
    { disableAllHooks?: boolean; disableAgentView?: boolean; cairnPaidMarker?: string; hooks?: Record<string, { hooks: Hook[] }[]> };
  const { disableAllHooks, disableAgentView, cairnPaidMarker, hooks } = settings(paid.flags);
  assert.deepEqual([disableAllHooks, disableAgentView], [false, true]);
  assert.equal(cairnPaidMarker, join(`${paths.routeDirectory}.ran`, basename(paid.flags[1] ?? "")));
  assert.deepEqual(Object.keys(hooks ?? {}).sort(), ["PreCompact", "SessionStart", "UserPromptSubmit"]);
  for (const [group] of Object.values(hooks ?? {})) {
    const hook = group?.hooks[0];
    assert.match(hook?.command ?? "", /paid-sessions-hook\.mjs.{1,3}\S*paid-sessions.{1,3}'?work'?.+\.ran.+\|\| \{ \[ \$\? = 2 \] \|\| echo "Cairn: resume this agent" >&2; exit 2; \}$/u);
    assert.deepEqual([hook?.timeout, hook?.onFailure], [11, "block"]);
  }
  const program = `${paidConversationsPath(paths.root)}-hook.mjs`;
  assert.equal(existsSync(program), true);
  assert.deepEqual([settings(plain.flags).hooks, settings(plain.flags).disableAllHooks], [undefined, undefined]);
  rmSync(program);
  mkdirSync(program);
  assert.equal((await route.launchArgs("work", "claude", "w1:p3")).accepted, false);
});

void test("the paid hook marks the pane only for a session on record, and stops the prompt of any other", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const paths = scratch(context);
  const folder = paidConversationsPath(paths.root);
  const marker = join(paths.root, "ran", "lane");
  const program = writePaidHook(folder);
  const id = (digit: string) => `${digit.repeat(8)}-1111-4111-8111-111111111111`;
  const run = (sessionId: string, event: string, source = "", name = "work", store = folder) =>
    runHook(program, [store, name, marker], { session_id: sessionId, hook_event_name: event, source });
  const unrecorded = "Cairn: this conversation is not recorded on this paid key. Type /clear or start a new agent on it.\n";
  const otherKey = "Cairn: this conversation runs on another paid key. Start a new agent on it.\n";
  const first = await run(id("1"), "SessionStart", "startup");
  const folderFlushes = process.platform === "win32" ? [] : [`fsync ${basename(folder)}`, `fsync ${basename(paths.root)}`];
  assert.deepEqual(first.writes.map((write) => write.replace(/(\.json)?\.\d+$/u, "")),
    [`fsync ${id("1")}`, `rename ${id("1")}`, ...folderFlushes, "marker"], "the record is on disk before the marker");
  for (const [sessionId, event, source, name, recorded, marked, said] of [
    [id("1"), "SessionStart", "startup", "work", "work", true, ""],
    [id("2"), "SessionStart", "fork", "work", "work", true, ""],
    [id("3"), "SessionStart", "resume", "work", null, false, ""],
    [id("3"), "UserPromptSubmit", "", "work", null, false, unrecorded],
    [id("3"), "PreCompact", "", "work", null, false, unrecorded],
    [id("4"), "SessionStart", "fork", "work", null, false, ""],
    [id("5"), "SessionStart", "clear", "work", "work", true, ""],
    [id("5"), "UserPromptSubmit", "", "work", "work", true, ""],
    [id("5"), "SessionStart", "compact", "work", "work", true, ""],
    [id("1"), "UserPromptSubmit", "", "other", "work", true, otherKey],
    [id("1"), "SessionStart", "startup", "other", "work", false, ""],
  ] as const) {
    const row = `${sessionId} ${event} ${source} ${name}`;
    const ran = await run(sessionId, event, source, name);
    assert.deepEqual([ran.code, ran.said, ran.blocked], [0, said, said !== ""], row);
    assert.deepEqual([recordedPaidKey(folder, sessionId), existsSync(marker)], [recorded, marked], row);
  }
  const blocked = join(paths.root, "a-file");
  writeFileSync(blocked, "");
  for (const [sessionId, store] of [["../escape", folder], [id("6"), blocked]] as const) {
    await run(id("5"), "SessionStart", "resume");
    const { code, said } = await run(sessionId, "SessionStart", "startup", "work", store);
    assert.equal(code, 2, sessionId);
    assert.match(said, /^Cairn did not send this: the paid record cannot be used \(.+\)\.$/mu);
    assert.equal(existsSync(marker), false);
  }
});

void test("a paid lane's port names its key only while its marker is there, also after a restart", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const paths = scratch(context);
  const upstream = await recordingUpstream(context);
  const clock = new StepClock();
  const open = paidRoute(context, paths, upstream.port, clock);
  const first = open();
  const paid = await first.launchArgs("work", "claude", "w1:p1");
  const plain = await first.launchArgs(null, "claude", "w1:p2");
  assert.ok(paid.accepted && plain.accepted);
  paid.settle?.();
  const port = portOf(paid.flags);
  await exchange(portOf(plain.flags), TUNNEL);
  assert.equal(headerOf(upstream.heads.pop() ?? "", "Proxy-Authorization"), `Bearer ${KEY}`);
  const basic = `Basic ${Buffer.from(`paid-work:${KEY}`).toString("base64")}`;
  const held = async () => {
    const reply = exchange(port, TUNNEL);
    await until(() => clock.pending() > 0, context.signal);
    return { reply };
  };
  const unheard = await held();
  clock.advance(10_000);
  assert.match(await unheard.reply, /^HTTP\/1\.1 403 /u);
  assert.deepEqual(upstream.heads, []);

  const waiting = await held();
  const marker = join(`${paths.routeDirectory}.ran`, basename(paid.flags[1] ?? ""));
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, "");
  clock.advance(100);
  await waiting.reply;
  assert.equal(headerOf(upstream.heads.at(-1) ?? "", "Proxy-Authorization"), basic);

  first.stop();
  const second = open();
  second.recover();
  await second.prepare();
  await exchange(port, TUNNEL);
  assert.equal(headerOf(upstream.heads[1] ?? "", "Proxy-Authorization"), basic);
  rmSync(marker);
  const again = await held();
  clock.advance(10_000);
  assert.match(await again.reply, /^HTTP\/1\.1 403 /u);

  writeFileSync(marker, "");
  const tunnel = createConnection({ port, host: "127.0.0.1" });
  context.after(() => tunnel.destroy());
  const closed = once(tunnel, "close");
  tunnel.write(TUNNEL);
  await once(tunnel, "data");
  rmSync(marker);
  tunnel.write("sent on a tunnel already open");
  await closed;

  const resumed = await second.launchArgs("work", "claude", "w1:p2");
  assert.ok(resumed.accepted);
  resumed.resumesRecorded?.();
  await exchange(portOf(resumed.flags), TUNNEL);
  assert.equal(upstream.heads.length, 4);
  resumed.release?.();
  assert.equal(existsSync(join(`${paths.routeDirectory}.ran`, basename(resumed.flags[1] ?? ""))), false);
});

void test("a row is paid only where the process in its pane now was started on the recorded key", async (context) => {
  const paths = scratch(context);
  const recorded = "11111111-1111-4111-8111-111111111111";
  const conversations = paidConversationsPath(paths.root);
  mkdirSync(conversations, { recursive: true });
  writeFileSync(join(conversations, recorded), "work");
  const settings = (name: string, content: object) => {
    writeFileSync(join(paths.root, name), JSON.stringify(content));
    return join(paths.root, name);
  };
  const paid = settings("paid.json", { cairnPaidKey: "work", cairnPaidMarker: join(paths.root, "marker") });
  const ordinary = settings("ordinary.json", {});
  const leader = (pid: number, argv: readonly string[]) => ({ shell_pid: 10, foreground_process_group_id: pid, foreground_processes: [{ pid, argv }] });
  const codex = (...flags: string[]) => leader(20, ["codex", "resume", recorded, ...flags]);
  let info: unknown;
  const reader = new PaidPaneReader({ conversations, readProcessInfo: () => Promise.resolve(info), onDiagnostic: () => undefined });
  /** The row and the record's key after a list that has seen this process. */
  const listed = async (kind: "claude" | "codex", process: unknown) => {
    info = process;
    const event: RawFeedEvent = { event: "agent.list", agents: [{ ...agentIn("w1:p1"), agent: kind, cairn_agent_id: "bound-agent",
      cairn_agent_id_status: "bound", agent_session: { source: `herdr:${kind}`, agent: kind, kind: "id", value: recorded } }] };
    reader.apply(event);
    await new Promise((done) => setImmediate(done));
    const stamped = reader.apply(event);
    await new Promise((done) => setImmediate(done));
    assert.ok(stamped.event === "agent.list");
    return [stamped.agents[0]?.paid_key ?? stamped.agents[0]?.paid_record, reader.seen(stamped.agents)[0]?.paidSeen.key];
  };
  const claude = (pid: number, ...flags: string[]) => leader(pid, ["C:\\Tools\\claude.exe", ...flags]);
  const rows: readonly (readonly [string, "claude" | "codex", unknown, readonly unknown[]])[] = [
    ["the paid agent", "claude", claude(20, "--settings", paid), ["work", "work"]],
    ["an ordinary agent in its pane, on its conversation", "claude", claude(30, "--settings", ordinary), ["unmatched", null]],
    ["a claude typed by hand in its terminal", "claude", claude(40), ["unmatched", null]],
    ["a shim's shell in front, naming the paid file", "claude", leader(50, ["cmd.exe", "/c", "claude", "--settings", paid]), ["unmatched", null]],
    ["a settings file that is gone", "claude", claude(60, "--settings", join(paths.root, "gone.json")), ["unreadable", undefined]],
    ["no argument list", "claude", { shell_pid: 10, foreground_process_group_id: 20, foreground_processes: [{ pid: 20 }] }, ["unreadable", undefined]],
    ["a paid Codex", "codex", codex("-c", "model_provider='cairn-gateway-paid'", "-m", "paid-work/gpt-5.5"), ["work", "work"]],
    ["an ordinary Codex on a paid conversation", "codex", codex(), ["unmatched", null]],
  ];
  for (const [name, kind, process, expected] of rows) assert.deepEqual(await listed(kind, process), expected, name);
});

void test("an answer about a process that has since left marks nothing", async (context) => {
  const paths = scratch(context);
  const recorded = "11111111-1111-4111-8111-111111111111";
  const conversations = paidConversationsPath(paths.root);
  mkdirSync(conversations, { recursive: true });
  writeFileSync(join(conversations, recorded), "work");
  const paid = join(paths.root, "paid.json");
  writeFileSync(paid, JSON.stringify({ cairnPaidKey: "work", cairnPaidMarker: join(paths.root, "marker") }));
  const asked: ((info: unknown) => void)[] = [];
  const reader = new PaidPaneReader({ conversations, onDiagnostic: () => undefined,
    readProcessInfo: () => new Promise((answer) => asked.push(answer)) });
  const list = (...agents: ReturnType<typeof agentIn>[]) => reader.apply({ event: "agent.list", agents });
  const conversation = { ...agentIn("w1:p1"), agent_session: { source: "herdr:claude", agent: "claude", kind: "id" as const, value: recorded } };

  list(conversation);
  list();
  asked[0]!({ shell_pid: 10, foreground_process_group_id: 20, foreground_processes: [{ pid: 20, argv: ["claude", "--settings", paid] }] });
  await new Promise((done) => setImmediate(done));
  const next = list(conversation);
  assert.ok(next.event === "agent.list");
  assert.deepEqual([next.agents[0]?.paid_key, next.agents[0]?.paid_record], [undefined, "unreadable"]);
});

/** A paid conversation's reader, with the reads left for the test to answer and a clock it steps. */
function heldReader(context: TestContext) {
  const paths = scratch(context);
  const recorded = "11111111-1111-4111-8111-111111111111";
  const conversations = paidConversationsPath(paths.root);
  mkdirSync(conversations, { recursive: true });
  writeFileSync(join(conversations, recorded), "work");
  const paid = join(paths.root, "paid.json");
  writeFileSync(paid, JSON.stringify({ cairnPaidKey: "work", cairnPaidMarker: join(paths.root, "marker") }));
  const asked: ((info: unknown) => void)[] = [];
  const clock = { nowMs: 0 };
  const reader = new PaidPaneReader({ conversations, onDiagnostic: () => undefined, now: () => clock.nowMs,
    readProcessInfo: () => new Promise((answer) => asked.push(answer)) });
  const conversation = { ...agentIn("w1:p1"), cairn_agent_id: "bound-agent", cairn_agent_id_status: "bound" as const,
    agent_session: { source: "herdr:claude", agent: "claude", kind: "id" as const, value: recorded } };
  const list = () => {
    const stamped = reader.apply({ event: "agent.list", agents: [conversation] });
    assert.ok(stamped.event === "agent.list");
    return { mark: stamped.agents[0]?.paid_key ?? stamped.agents[0]?.paid_record, seen: reader.seen(stamped.agents) };
  };
  const answer = async () => {
    asked.at(-1)!({ shell_pid: 10, foreground_process_group_id: 20, foreground_processes: [{ pid: 20, argv: ["claude", "--settings", paid] }] });
    await new Promise((done) => setImmediate(done));
  };
  return { list, answer, clock, record: join(conversations, recorded) };
}

void test("a reading that the lists did not renew stops counting, and one slow read does not", async (context) => {
  const { list, answer, clock } = heldReader(context);
  list();
  await answer();
  assert.equal(list().mark, "work");
  // A read slower than one list, and a burst of lists while it is on its way, leave a healthy row alone.
  assert.equal(list().mark, "work");
  assert.equal(list().mark, "work");
  clock.nowMs = 5_000;
  assert.equal(list().mark, "unreadable", "the process may be another by now");
});

void test("a paid record that cannot be read changes nothing in the agent's record", async (context) => {
  const { list, answer, record } = heldReader(context);
  list();
  await answer();
  assert.deepEqual(list().seen.map((update) => update.paidSeen.key), ["work"]);
  writeFileSync(record, "not a key name!");
  assert.deepEqual(list().seen, []);
});

void test("a restarted connector leaves a paid lane's port closed when the key name is not valid", async (context) => {
  const paths = scratch(context);
  const open = paidRoute(context, paths, 18456);
  const first = open();
  const paid = await first.launchArgs("work", "claude", "w1:p1");
  assert.ok(paid.accepted);
  const file = paid.flags[1] ?? "";
  const port = portOf(paid.flags);
  first.stop();
  writeFileSync(file, readFileSync(file, "utf8").replace('"work"', '"Not A Name"'));
  const second = open();
  second.recover();
  await second.prepare();
  await assert.rejects(exchange(port, TUNNEL), /ECONNREFUSED/u);
});

void test("a paid launch with no gateway route or with a pinned profile is refused, not sent another way", async (context) => {
  const paths = scratch(context);
  const table = new LaunchRouteTable(undefined);
  const gateway = { route: routeFor(paths), probe: () => assert.fail("a refused launch probes nothing") };
  for (const [name, route, profile] of [["no gateway", undefined, undefined], ["pinned profile", gateway, { permissions: {} }]] as const) {
    const outcome = await launchArgsBilling("work", table, route, "claude", "w1:p1", 1000, paths.files, paths.root, undefined, undefined, profile);
    assert.equal(outcome.accepted ? "accepted" : outcome.reason, PAID_ROUTE_REFUSAL, name);
  }
});

void test("a paid Codex lane keeps its port's number across a restart, and takes no other", async (context) => {
  const paths = scratch(context);
  const portPath = join(paths.root, "state", "paid-codex-ingress-port");
  const routeAt = () => new GatewayLaunchRoute({ ports: { gemini: 18453 }, clientKeyPath: paths.keyPath, routeDirectory: paths.routeDirectory,
    paidCodexIngressPortPath: portPath, platform: "linux", readKey: () => ({ kind: "read", key: KEY, identity: "fixture" }) });
  const flags = async (route: GatewayLaunchRoute) => {
    route.geminiUpstreamBound();
    return await route.launchArgs("work", "codex", "w1:p1");
  };
  const port = (values: readonly string[]) => Number(/127\.0\.0\.1:(\d+)\/paid\/work\/v1/u.exec(values.join(" "))?.[1]);

  const first = routeAt();
  const before = port(flagsOf(await flags(first)));
  assert.ok(before > 0);
  assert.equal(readFileSync(portPath, "utf8"), `${String(before)}\n`);
  first.stop();

  const holder = createServer().listen(before, "127.0.0.1");
  await once(holder, "listening");
  const taken = routeAt();
  context.after(() => taken.stop());
  assert.equal((await flags(taken)).accepted, false);
  assert.equal(readFileSync(portPath, "utf8"), `${String(before)}\n`, "the number running agents hold is kept");
  holder.close();
  await once(holder, "close");
  assert.equal(port(flagsOf(await flags(taken))), before, "a later start gets the port once it is free");

  writeFileSync(portPath, "not a port\n");
  const unreadable = routeAt();
  context.after(() => unreadable.stop());
  assert.equal((await flags(unreadable)).accepted, false);
});

void test("a paid Codex launch waits for the Gemini port and asks only whether its balancer answers", async (context) => {
  const paths = scratch(context);
  const route = new GatewayLaunchRoute({ ports: { gemini: 18453 }, clientKeyPath: paths.keyPath, routeDirectory: paths.routeDirectory,
    paidCodexIngressPortPath: join(paths.root, "state", "paid-codex-ingress-port"), platform: "linux",
    readKey: () => ({ kind: "read", key: KEY, identity: "fixture" }) });
  context.after(() => route.stop());
  const probes: unknown[] = [];
  const gateway = { route,
    probe: (kind: string, _waitMs: number, reachOnly?: boolean) => { probes.push([kind, reachOnly]); return Promise.resolve({ reachable: true } as const); },
    waitForGeminiPort: () => { route.geminiUpstreamBound(); return Promise.resolve(); } };
  const outcome = await launchArgsBilling("work", new LaunchRouteTable(undefined), gateway, "codex", "w1:p1", 1_000, paths.files, paths.root);
  assert.equal(outcome.accepted, true);
  assert.deepEqual(probes, [["gemini", true]]);
});

void test("a paid Codex launch without a gateway route is refused, never sent to a configured route or own login", async (context) => {
  const paths = scratch(context);
  const table = new LaunchRouteTable({ codex: { label: "codex-lb", modelProvider: "codex-lb" } });
  const outcome = await launchArgsBilling("work", table, undefined, "codex", "w1:p1", 1_000, paths.files, paths.root);
  assert.deepEqual([outcome.accepted, outcome.accepted ? "" : outcome.reason], [false, "A paid Codex key needs this machine's Gemini gateway route."]);
  const grok = await launchArgsBilling("grok", table, undefined, "codex", "w1:p1", 1_000, paths.files, paths.root);
  assert.deepEqual([grok.accepted, grok.accepted ? "" : grok.reason], [false, "The Grok account needs this machine's Gemini gateway route."]);
});

function assertHeliumSettings(text: string): void {
  const models = ["gemini-helium", "gemini-helium-minimal", "gemini-helium-low", "gemini-helium-medium",
    "gemini-helium-high", "gemini-helium-xhigh"];
  const customModels = Object.fromEntries(models.map(model => [model, { modelName: model, label: model, apiProvider: "API_PROVIDER_GOOGLE_GEMINI" }]));
  assert.deepEqual(JSON.parse(text), { showFeedbackSurvey: false, modelProvider: "gemini", customModelsConfig: { customModels } });
}

void test("on Windows the Gemini settings sit in the protected launch folder and must stay private", {
  skip: process.platform !== "win32",
}, async context => {
  const paths = scratch(context);
  const configPath = join(paths.root, "herdr.toml");
  writeFileSync(configPath, "[session]\nresume_agents_on_restore = false\n");
  const restore = new HerdrRestoreGate(() => ({ configPath, executable: process.execPath, installConfigDirectory: paths.root }),
    (path) => Promise.resolve({ path }), () => Promise.resolve(true));
  let settingsArePrivate = true;
  const protectedFolders: string[] = [];
  const route = new GatewayLaunchRoute({ ports: { gemini: 18453 }, clientKeyPath: paths.keyPath, routeDirectory: paths.routeDirectory,
    geminiIngressPortPath: join(dirname(paths.routeDirectory), "gemini-port"), geminiRestoreGate: restore, platform: "win32",
    windowsPrivacy: {
      fileIsPrivate: path => Promise.resolve(!path.endsWith("agy-gateway-settings.json") || settingsArePrivate),
      makePrivateDirectory: path => { protectedFolders.push(path); mkdirSync(path, { recursive: true }); return Promise.resolve(true); },
      writePrivateFile: (target, text) => { writeFileSync(target, text, { flag: "wx" }); return Promise.resolve(true); },
    } });
  context.after(() => route.stop());
  await route.prepare();
  await route.startGeminiIngress();
  restore.generationChanged(7);
  const launch = await route.launchArgs("gemini", "pane");
  assert.ok(launch.accepted && launch.childEnv !== undefined, JSON.stringify(launch));
  const folder = join(dirname(paths.routeDirectory), "gemini-windows");
  assert.deepEqual(launch.flags, ["--no-server", "--settings", join(folder, "agy-gateway-settings.json")]);
  assertHeliumSettings(readFileSync(launch.flags[2]!, "utf8"));
  assert.ok(protectedFolders.includes(folder));
  assert.equal(await launch.verify(), undefined);
  settingsArePrivate = false;
  assert.equal(await launch.verify(), GEMINI_GATEWAY_REFUSALS["route-target-invalid"]);
});

void test("launchArgsWith passes lane skillOverrides on gateway, paid, own-login, and managed static routes without pinning, and skips static --settings with one log line", async (context) => {
  const paths = scratch(context);
  const extraSettings = { skillOverrides: { "alpha-skill": "off", "beta-skill": "off" } };
  const privacy = fakePrivacy({ file: true, directory: true }, { files: [], directories: [] });
  const files = new ClaudeSettingsFiles({
    routeDirectory: join(paths.root, "state", "claude-settings-fake"),
    windowsPrivacy: privacy,
  });
  const route = new GatewayLaunchRoute({
    ports: { claude: 18456, codex: 18455 },
    claudeHome: paths.root,
    clientKeyPath: paths.keyPath,
    claudeCaCertPath: paths.caPath,
    routeDirectory: paths.routeDirectory,
    paidConversationsPath: paidConversationsPath(join(paths.root, "state")),
    windowsPrivacy: privacy,
  });
  context.after(() => route.stop());
  const gateway = { route, probe: () => Promise.resolve({ reachable: true } as const) };

  const gatewayOutcome = await launchArgsBilling(null, new LaunchRouteTable(undefined), gateway, "claude", "w1:p1", 1000, files, paths.root,
    undefined, undefined, undefined, true, undefined, extraSettings);
  assert.ok(gatewayOutcome.accepted && gatewayOutcome.verifySettings === undefined);
  const gatewayJson = JSON.parse(readFileSync(gatewayOutcome.flags[1]!, "utf8")) as Record<string, unknown>;
  assert.deepEqual(gatewayJson.skillOverrides, extraSettings.skillOverrides);
  assert.equal(gatewayJson.tui, "default");

  const paidOutcome = await launchArgsBilling("work", new LaunchRouteTable(undefined), gateway, "claude", "w1:p2", 1000, files, paths.root,
    undefined, undefined, undefined, true, undefined, extraSettings);
  assert.ok(paidOutcome.accepted && paidOutcome.verifySettings === undefined);
  const paidJson = JSON.parse(readFileSync(paidOutcome.flags[1]!, "utf8")) as Record<string, unknown>;
  assert.deepEqual(paidJson.skillOverrides, extraSettings.skillOverrides);

  const ownOutcome = await launchArgsBilling(null, new LaunchRouteTable(undefined), undefined, "claude", "w1:p3", 1000, files, paths.root,
    undefined, undefined, undefined, false, undefined, extraSettings);
  assert.ok(ownOutcome.accepted && ownOutcome.verifySettings === undefined);
  assert.deepEqual(JSON.parse(readFileSync(ownOutcome.flags[1]!, "utf8")), { ...extraSettings, tui: "default" });

  writeFileSync(paths.settingsPath, JSON.stringify({
    env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:43111" },
    skillOverrides: { "alpha-skill": "default", "other-skill": "off" },
  }));
  const staticTable = new LaunchRouteTable({ claude: { label: "Static route", settingsFile: paths.settingsPath } });
  const managedStatic = await launchArgsBilling(null, staticTable, undefined, "claude", "w1:p4", 1000, files, paths.root,
    undefined, undefined, undefined, true, undefined, extraSettings);
  assert.ok(managedStatic.accepted && managedStatic.managedRoute?.label === "Static route");
  assert.deepEqual(JSON.parse(readFileSync(managedStatic.flags[1]!, "utf8")), {
    env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:43111" },
    skillOverrides: { "alpha-skill": "off", "beta-skill": "off", "other-skill": "off" },
  });

  const diagnostics: string[] = [];
  const staticDirect = await launchArgsBilling(null, staticTable, undefined, "claude", "w1:p5", 1000, files, paths.root,
    undefined, undefined, undefined, false, undefined, extraSettings, (message) => diagnostics.push(message));
  assert.deepEqual(staticDirect, { accepted: true, flags: ["--settings", paths.settingsPath] });
  assert.equal(diagnostics.length, 1);

  const emptyOwn = await launchArgsBilling(null, new LaunchRouteTable(undefined), undefined, "claude", "w1:p6", 1000, files, paths.root);
  assert.ok(emptyOwn.accepted);
  assert.deepEqual(JSON.parse(readFileSync(emptyOwn.flags[1]!, "utf8")), { tui: "default" });
  const emptyStatic = await launchArgsBilling(null, staticTable, undefined, "claude", "w1:p7", 1000, files, paths.root,
    undefined, undefined, undefined, false, undefined, undefined, (message) => diagnostics.push(message));
  assert.deepEqual(emptyStatic, { accepted: true, flags: ["--settings", paths.settingsPath] });
  assert.equal(diagnostics.length, 1);
});
