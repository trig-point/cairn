import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as drain } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { WebSocketServer } from "ws";
import { parseClientMessage, parseServerMessage, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX, type AgentFeedStatusMessage } from "@cairn/contract";
import { configSchema } from "@cairn/contract/config";
import { buildInstallConfig, HOST_INSTALL_READINESS_CEILING_MILLISECONDS } from "@cairn/contract/install-config";
import { decodeSocketText } from "@cairn/contract/fleet";
import { checkHostReadiness, observeMemberRoster, observeGatewayFeed } from "../src/host-install-readiness.ts";
import { proveAdmission } from "../src/admission-front-door.ts";
import { fixtureLaunchctl } from "./host-install-fixture.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };

void test("slow admission proof keeps roster diagnostics out of the JSON result", options, async (context) => {
  const fixture = await rosterFixture(true);
  const output: string[] = [];
  const diagnostics: string[] = [];
  const member = configSchema.parse(buildInstallConfig({ role: "member", nodeId: fixture.status.nodeId!,
    uplinkUrl: "ws://127.0.0.1:8422/connector", environment: { HOME: fixture.root } }));
  context.mock.timers.enable({ apis: ["setTimeout"] });
  context.mock.method(process.stdout, "write", (text: string | Uint8Array) => { output.push(String(text)); return true; });
  serveRoster(fixture.server, { type: fixture.status.type, nodeId: fixture.status.nodeId, status: "feed-unavailable", reason: "daemon unavailable" },
    () => context.mock.timers.tick(30_001));
  try {
    assert.equal(await proveAdmission({ ...fixture.config, connector: member.connector }, fixture.status.nodeId!, "member-private-credential", {
      hello: () => Promise.resolve({ kind: "admitted", nodeId: fixture.status.nodeId! }),
    }, (line) => diagnostics.push(line)), true);
    assert.deepEqual(output, []);
    assert.deepEqual(diagnostics, ["Agent CLIs on the member: not reported"]);
  } finally { context.mock.restoreAll(); context.mock.timers.reset(); await fixture.close(); }
});

async function rosterFixture(acceptedSession: boolean, operatorEmailMissing = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "roster-control-")));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const raw = buildInstallConfig({ role: "host", nodeId: "smoke-host", browserOrigin: "https://127.0.0.1", tunnelName: "scratch", environment });
  const session = randomBytes(32).toString("base64url");
  const expected = Buffer.from(acceptedSession ? session : randomBytes(32).toString("base64url")).toString("base64url");
  const index = "<html>readiness</html>";
  await writeFile(join(root, "index.html"), index);
  const httpServer = createServer((request, response) => {
    if (operatorEmailMissing && request.url === "/healthz") {
      response.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({
        status: "error", accessVerification: "on", error: "Missing sidecar.access.operatorEmail",
      }));
    } else response.end(request.url === "/" ? index : '{"accessVerification":"local"}');
  });
  httpServer.listen(0, raw.sidecar.bindHost);
  await once(httpServer, "listening");
  const server = new WebSocketServer({ server: httpServer,
    verifyClient: ({ req }: { req: IncomingMessage }) => req.headers["sec-websocket-protocol"]?.split(/,\s*/u).includes(`${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}${expected}`) === true,
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("scratch roster server has no TCP address");
  const config = configSchema.parse({ ...raw, sidecar: { ...raw.sidecar, bindHost: address.address, port: address.port, authToken: session, webBuildDirectory: root,
    ...(operatorEmailMissing ? { access: { teamDomain: ["setup", "example", "test"].join("."), audienceTag: "abcd".repeat(16) } } : {}) } });
  const frames = JSON.parse(await readFile(new URL("fixtures/host-feed/available.json", import.meta.url), "utf8")) as unknown[];
  const status = parseServerMessage(frames[0]);
  if (status.type !== "agent.feed.status" || status.nodeId === undefined) throw new Error("captured roster fixture has no node status");
  return { root, config, server, status, close: async () => {
    server.clients.forEach((socket) => socket.terminate());
    await new Promise<void>((settle, reject) => server.close((error) => { if (error === undefined) settle(); else reject(error); }));
    await new Promise<void>((settle, reject) => httpServer.close((error) => { if (error === undefined) settle(); else reject(error); }));
    await rm(root, { recursive: true, force: true });
  } };
}

function serveRoster(server: WebSocketServer, status: AgentFeedStatusMessage, onSubscribe?: () => void): void {
  server.on("connection", (socket) => socket.on("message", (data) => {
    const message = parseClientMessage(JSON.parse(decodeSocketText(data)));
    if (message.type === "hello") socket.send(JSON.stringify({ type: "hello.ack", requestId: message.requestId,
      protocolVersion: PROTOCOL_VERSION_MAX, protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [], ownerId: randomUUID() }));
    if (message.type === "agent.feed.subscribe") {
      onSubscribe?.();
      socket.send(JSON.stringify(status));
    }
  }));
}

void test("fresh Access setup finishes readiness and prints the missing operator email once", options, async (context) => {
  const fixture = await rosterFixture(true, true);
  context.after(() => fixture.close());
  serveRoster(fixture.server, fixture.status);
  const printed: string[] = [];
  const result = await checkHostReadiness({ config: fixture.config, manager: fixtureLaunchctl(join(fixture.root, "agents")).manager,
    agentKinds: ["claude", "codex"], services: [], logDirectory: fixture.root, print: (line) => printed.push(line),
    waitForRetry: () => assert.fail("missing operator email must not retry readiness") });
  assert.deepEqual(result, { ready: true });
  assert.deepEqual(printed.filter((line) => line.includes("sidecar.access.operatorEmail")),
    ["Set sidecar.access.operatorEmail in config.json, then restart the host sidecar."]);
});

void test("a Claude-only member passes only after the fresh roster subscription", options, async (context) => {
  const fixture = await rosterFixture(true);
  const memberStatus = { ...fixture.status, agentCliPresence: { claude: "present" as const } };
  const subscribed = Promise.withResolvers<void>();
  let publish: () => void = () => { throw new Error("fresh subscription was never observed"); };
  fixture.server.on("connection", (socket) => {
    socket.send(JSON.stringify(memberStatus));
    socket.on("message", (data) => {
      const message = parseClientMessage(JSON.parse(decodeSocketText(data)));
      if (message.type === "hello") socket.send(JSON.stringify({ type: "hello.ack", requestId: message.requestId,
        protocolVersion: PROTOCOL_VERSION_MAX, protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [], ownerId: randomUUID() }));
      if (message.type === "agent.feed.subscribe") {
        publish = () => socket.send(JSON.stringify(memberStatus));
        subscribed.resolve();
      }
    });
  });
  try {
    const invocation = observeMemberRoster(fixture.config, fixture.status.nodeId!, context.signal);
    const first = await Promise.race([subscribed.promise.then(() => "subscribed"), invocation.then(() => "completed")]);
    assert.equal(first, "subscribed", "a cached row must not complete before the new subscription");
    publish();
    assert.deepEqual(await invocation, { ready: true });
  } finally { await fixture.close(); }
});

void test("host readiness waits for every recorded kind on the subscribed feed", options, async (context) => {
  const fixture = await rosterFixture(true);
  serveRoster(fixture.server, { ...fixture.status, agentCliPresence: { claude: "present", codex: "missing" } });
  const observed = Promise.withResolvers<void>();
  let completed = false;
  context.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const invocation = checkHostReadiness({ config: fixture.config, manager: fixtureLaunchctl(join(fixture.root, "agents")).manager,
      agentKinds: ["claude", "codex"], services: [], logDirectory: fixture.root, print: () => {}, onFeedStatus: () => observed.resolve(), waitForRetry: () => Promise.resolve() })
      .then((result) => { completed = true; return result; });
    await observed.promise;
    await drain();
    assert.equal(completed, false, "a missing recorded kind must not satisfy readiness before the ceiling");
    context.mock.timers.tick(HOST_INSTALL_READINESS_CEILING_MILLISECONDS);
    assert.deepEqual(await invocation, { ready: false,
      reason: `connector did not report recorded agent CLI present: codex; connector log ${join(fixture.root, "connector.log")}; herdr log ${join(fixture.root, "herdr.log")}` });
  } finally { context.mock.timers.reset(); await fixture.close(); }
});

void test("an unavailable member roster is accepted with CLI presence explicitly unreported and not checked", options, async (context) => {
  const fixture = await rosterFixture(true);
  const output: string[] = [];
  context.mock.method(process.stdout, "write", (text: string | Uint8Array) => { output.push(String(text)); return true; });
  serveRoster(fixture.server, { type: fixture.status.type, nodeId: fixture.status.nodeId, status: "feed-unavailable", reason: "daemon unavailable" });
  try {
    assert.deepEqual(await observeMemberRoster(fixture.config, fixture.status.nodeId!, context.signal), { ready: true });
    assert.deepEqual(output, ["Agent CLIs on the member: not reported\n"]);
  } finally { context.mock.restoreAll(); await fixture.close(); }
});

void test("gateway wait reads a fresh authenticated member feed and rejects a refused session", options, async () => {
  for (const accepted of [true, false]) {
    const fixture = await rosterFixture(accepted);
    const status: AgentFeedStatusMessage = { ...fixture.status, actionCapabilities: ["gateway.key.issue"] };
    fixture.server.on("connection", (socket) => socket.send(JSON.stringify(status)));
    serveRoster(fixture.server, status);
    try {
      const reading = observeGatewayFeed(fixture.config, status.nodeId!, new AbortController().signal);
      if (accepted) assert.deepEqual(await reading, status);
      else await assert.rejects(reading, /Cannot read gateway status/u);
      await assert.rejects(observeGatewayFeed(fixture.config, status.nodeId!, AbortSignal.abort()));
    } finally { await fixture.close(); }
  }
});

const RELAY_HOST = ["relay", "example", "test"].join(".");
/** The host as the fleet's gateway machine, its feed answering ready, and a resolver for the relay hostname. */
async function gatewayReadiness(context: TestContext, relayLookup: (hostname: string) => Promise<unknown>, relayMustResolve?: boolean) {
  const fixture = await rosterFixture(true);
  context.after(() => fixture.close());
  serveRoster(fixture.server, fixture.status);
  const config = { ...fixture.config, connector: { ...fixture.config.connector!,
    modelGateway: { mode: "gateway" as const, relayUrl: `wss://${RELAY_HOST}`, clientKeyPath: join(fixture.root, "client-key") } } };
  const printed: string[] = [];
  const result = await checkHostReadiness({ config, manager: fixtureLaunchctl(join(fixture.root, "agents")).manager, agentKinds: ["claude", "codex"],
    services: [], logDirectory: fixture.root, print: (line) => printed.push(line), waitForRetry: () => Promise.resolve(),
    relayLookup, ...(relayMustResolve === undefined ? {} : { relayMustResolve }) });
  return { result, printed };
}

const unresolvable = (hostname: string): Promise<never> => Promise.reject(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" }));

void test("a gateway machine whose relay hostname does not resolve passes host readiness with a line naming it", options, async (context) => {
  const { result, printed } = await gatewayReadiness(context, unresolvable);
  assert.deepEqual(result, { ready: true });
  assert.equal(printed.at(-1), `readiness: relay hostname ${RELAY_HOST} does not resolve (ENOTFOUND)`);
});

void test("under guided setup, a relay hostname that does not resolve fails host readiness", options, async (context) => {
  const { result } = await gatewayReadiness(context, unresolvable, true);
  assert.deepEqual(result, { ready: false, reason: `relay hostname ${RELAY_HOST} does not resolve (ENOTFOUND)` });
});

void test("a gateway machine whose relay hostname resolves passes host readiness with no relay line", options, async (context) => {
  const looked: string[] = [];
  const { result, printed } = await gatewayReadiness(context, (hostname) => { looked.push(hostname); return Promise.resolve([]); }, true);
  assert.deepEqual(result, { ready: true });
  assert.deepEqual(looked, [RELAY_HOST]);
  assert.equal(printed.some((line) => line.includes("relay hostname")), false);
});
