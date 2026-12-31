import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { parseServerMessage, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX, SPAWN_ACTION_CAPABILITIES } from "@cairn/contract";
import { decodeSocketText } from "@cairn/contract/fleet";
import { configSchema } from "@cairn/contract/config";
import { buildHostInstallConfig, HOST_INSTALL_SERVICE_PREFIX } from "@cairn/contract/install-config";
import { serviceName, type ServiceSpec } from "@cairn/host-service";
import { fixtureLaunchctl } from "./host-install-fixture.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { checkHostReadiness, heldHealthProblem, type ReadinessInputs, evaluateHostFeed } from "../src/host-install-readiness.ts";

for (const [fixture, expected] of [["available", "ready"], ["connector-absent", "connector not ready"], ["herdr-unavailable", "host feed unavailable"]] as const) void test(`captured ${fixture} host status is classified as ${expected}`, async () => {
  const frames = JSON.parse(await readFile(new URL(`fixtures/host-feed/${fixture}.json`, import.meta.url), "utf8")) as unknown[];
  assert.ok(frames.length > 0);
  for (const frame of frames) {
    const status = parseServerMessage(frame);
    assert.equal(status.type, "agent.feed.status");
    if (status.type !== "agent.feed.status") throw new Error("fixture has no host status");
    const result = evaluateHostFeed(status, "smoke-host", true, []);
    assert.equal(result.ready, expected === "ready");
    if (!result.ready) assert.ok(result.reason.includes(expected));
    assert.equal(evaluateHostFeed(status, "another-node", true, []).ready, false);
  }
});

function hostReporting(agentCliPresence: Readonly<Record<string, string>>) {
  const status = parseServerMessage({
    type: "agent.feed.status", nodeId: "smoke-host", status: "feed-available",
    actionCapabilities: SPAWN_ACTION_CAPABILITIES,
    agentCliPresence,
  });
  assert.ok(status.type === "agent.feed.status");
  return status;
}

for (const missing of ["claude", "codex"] as const) void test(`host readiness names recorded ${missing} when another CLI is present`, () => {
  const status = hostReporting({ claude: "present", codex: "present", [missing]: "missing" });
  assert.deepEqual(evaluateHostFeed(status, "smoke-host", true, ["claude", "codex"]), {
    ready: false, reason: `connector did not report recorded agent CLI present: ${missing}`,
  });
  assert.deepEqual(evaluateHostFeed(status, "smoke-host", false, []), { ready: false, reason: `connector agent CLI reported missing: ${missing}` });
});

for (const { reported, recorded, answer } of [
  { reported: { gemini: "present" }, recorded: ["gemini"], answer: { ready: true } },
  { reported: {}, recorded: ["gemini"], answer: { ready: false, reason: "connector did not report recorded agent CLI present: gemini" } },
  { reported: { claude: "present" }, recorded: ["claude", "gemini"], answer: { ready: true } },
  { reported: { gemini: "present" }, recorded: ["claude", "gemini"], answer: { ready: false, reason: "connector did not report recorded agent CLI present: claude" } },
  { reported: { gemini: "present" }, recorded: [], answer: { ready: true } },
] as const) void test(`readiness with ${recorded.join(" and ") || "nothing"} recorded and ${Object.keys(reported).join(", ") || "nothing"} reported is ${answer.ready ? "ready" : "not ready"}`, () => {
  assert.deepEqual(evaluateHostFeed(hostReporting(reported), "smoke-host", true, recorded), answer);
});

const DOMAIN = ["example", "test"].join(".");
const access = { teamDomain: `team.${DOMAIN}`, audienceTag: "a".repeat(64), operatorEmail: `operator@${DOMAIN}` };
const readinessOptions = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
async function readinessFixture(body: (inputs: ReadinessInputs) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cai2055-f2-"));
  try {
    const connectorLabel = `${HOST_INSTALL_SERVICE_PREFIX}connector`;
    const raw = buildHostInstallConfig({
      nodeId: "smoke-host", browserOrigin: `https://browser.${DOMAIN}`, uplinkHostname: `uplink.${DOMAIN}`,
      tunnelName: "cairn", reviewResearchHostNodeId: "research", environment: { HOME: root },
      repositoryRoot: root, nodeProgram: process.execPath, connectorLabel,
    });
    const config = configSchema.parse({ ...raw, sidecar: { ...raw.sidecar, authToken: randomBytes(32).toString("base64url") } });
    const service: ServiceSpec = {
      target: { kind: "launchd", label: connectorLabel }, program: process.execPath,
      arguments: [], workingDirectory: root, environment: {}, agentCommands: [], run: { kind: "always" },
    };
    const launchctl = fixtureLaunchctl(join(root, "agents"));
    assert.equal((await launchctl.manager.register(service)).outcome, "registered");
    const running = await readFile(new URL("fixtures/launchd/host-install-running.txt", import.meta.url), "utf8");
    // Source: retained-HOME launchctl capture, with fixture path and waiting state.
    launchctl.control.printOverride = () => ({ exitCode: 0, stdout: running.replace("state = running", "state = waiting").replace("<SCRATCH>/agents/cairn-smoke-2055.sidecar.plist", join(root, "agents", `${serviceName(service.target)}.plist`)), stderr: "" });
    await body({ config, manager: launchctl.manager, agentKinds: ["claude", "codex"], services: [service], logDirectory: root, print: () => {} });
  } finally { await rm(root, { recursive: true, force: true }); }
}

for (const kind of ["missing", "unreadable"] as const) void test(`a${kind === "unreadable" ? "n" : ""} ${kind} sidecar index returns its named refusal before the service ceiling`, readinessOptions, async () => {
  await readinessFixture(async (inputs) => {
    const indexPath = join(inputs.config.sidecar.webBuildDirectory!, "index.html");
    if (kind === "unreadable") await mkdir(indexPath, { recursive: true });
    const waitForRetry = (signal: AbortSignal) => signal.aborted ? Promise.resolve()
      : new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    assert.deepEqual(await checkHostReadiness({ ...inputs, waitForRetry }),
      { ready: false, reason: `sidecar web build is missing or unreadable at ${indexPath}` });
  });
});

void test("host readiness announces the sidecar answering over HTTP before its later checks", readinessOptions, async (context) => {
  await readinessFixture(async (inputs) => {
    const server = createServer((request, response) => { response.end(request.url === "/" ? "index" : JSON.stringify({ accessVerification: verification })); });
    let verification = "local";
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    context.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
    await mkdir(inputs.config.sidecar.webBuildDirectory!, { recursive: true });
    await writeFile(join(inputs.config.sidecar.webBuildDirectory!, "index.html"), "index");
    const config = { ...inputs.config, sidecar: { ...inputs.config.sidecar, bindHost: "127.0.0.1", port: (server.address() as { port: number }).port } };
    let stop = () => {};
    const clock = { now: () => 0, schedule: (callback: () => void) => { stop = callback; return () => {}; },
      wait: (_milliseconds: number, signal: AbortSignal) => signal.aborted ? Promise.resolve()
        : new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })) };
    let upgraded = false;
    server.on("upgrade", (_request, socket) => { upgraded = true; socket.destroy(); stop(); });
    const upgradedAtAnnouncement: boolean[] = [];
    await checkHostReadiness({ ...inputs, config, clock, services: [],
      waitForRetry: () => assert.fail("A web-address host without Access must accept local health"),
      onHttpReady: () => { upgradedAtAnnouncement.push(upgraded); stop(); } });
    config.sidecar.access = access;
    const result = await checkHostReadiness({ ...inputs, config, clock, services: [],
      waitForRetry: () => { verification = "on"; return Promise.resolve(); },
      onHttpReady: () => { assert.equal(verification, "on"); upgradedAtAnnouncement.push(upgraded); stop(); } });
    assert.deepEqual(upgradedAtAnnouncement, [false, false]);
    assert.equal(result.ready, false);
  });
});

void test("a held health body must name the hold and real access verification", () => {
  const held = (overrides: object) => ({ status: "ok", updateHold: true, accessVerification: "on", ...overrides });
  assert.equal(heldHealthProblem(held({}), "on"), undefined);
  assert.equal(heldHealthProblem(held({ accessVerification: "local" }), "local"), undefined);
  assert.match(heldHealthProblem(held({ accessVerification: "local" }), "on") ?? "", /access verification/u);
  assert.match(heldHealthProblem(held({ updateHold: false }), "on") ?? "", /not held/u);
  assert.match(heldHealthProblem({ status: "ok", accessVerification: "on" }, "on") ?? "", /not held/u);
  assert.match(heldHealthProblem(held({ accessVerification: "off" }), "on") ?? "", /access verification/u);
  assert.match(heldHealthProblem(held({ status: "unavailable" }), "on") ?? "", /not ready/u);
  assert.match(heldHealthProblem(null, "on") ?? "", /not held/u);
});

void test("held host readiness verifies health and source revision without the web build or feed", readinessOptions, async (context) => {
  await readinessFixture(async (inputs) => {
    const paths: string[] = [];
    let upgraded = false;
    const server = createServer((request, response) => {
      paths.push(request.url ?? "");
      if (request.url === "/healthz") return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "ok", updateHold: true, accessVerification: "local" }));
      if (request.url === "/source-sha.txt") return void response.end("held-release\n");
      return void response.writeHead(503).end("still starting");
    });
    server.on("upgrade", (_request, socket) => { upgraded = true; socket.destroy(); });
    context.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    await mkdir(inputs.config.sidecar.webBuildDirectory!, { recursive: true });
    await writeFile(join(inputs.config.sidecar.webBuildDirectory!, "source-sha.txt"), "held-release\n");
    const config = { ...inputs.config, sidecar: { ...inputs.config.sidecar, bindHost: "127.0.0.1", port: (server.address() as { port: number }).port } };
    assert.deepEqual(await checkHostReadiness({ ...inputs, config, services: [], updateHold: true,
      waitForRetry: () => assert.fail("Held web host without Access must accept local health") }), { ready: true });
    assert.deepEqual([...new Set(paths)].sort(), ["/healthz", "/source-sha.txt"]);
    assert.equal(upgraded, false);
  });
});

void test("held host readiness fails closed when access verification is not on or local", readinessOptions, async (context) => {
  await readinessFixture(async (inputs) => {
    const server = createServer((request, response) => request.url === "/source-sha.txt"
      ? response.end("held-release\n")
      : response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "ok", updateHold: true, accessVerification: "local" })));
    context.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    await mkdir(inputs.config.sidecar.webBuildDirectory!, { recursive: true });
    await writeFile(join(inputs.config.sidecar.webBuildDirectory!, "source-sha.txt"), "held-release\n");
    const config = { ...inputs.config, sidecar: { ...inputs.config.sidecar, bindHost: "127.0.0.1", port: (server.address() as { port: number }).port } };
    let stop = () => {};
    let retries = 0;
    const clock = { now: () => 0, schedule: (callback: () => void) => { stop = callback; return () => {}; },
      wait: (_milliseconds: number, signal: AbortSignal) => signal.aborted ? Promise.resolve()
        : new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })) };
    const waitForRetry = () => {
      retries += 1;
      if (retries >= 3) stop();
      return Promise.resolve();
    };
    config.sidecar.access = access;
    const result = await checkHostReadiness({ ...inputs, config, services: [], updateHold: true, clock, waitForRetry });
    assert.equal(result.ready, false);
  });
});

void test("held readiness refuses an empty source revision file", readinessOptions, async () => {
  await readinessFixture(async (inputs) => {
    await mkdir(inputs.config.sidecar.webBuildDirectory!, { recursive: true });
    await writeFile(join(inputs.config.sidecar.webBuildDirectory!, "source-sha.txt"), "\n");
    const result = await checkHostReadiness({ ...inputs, services: [], updateHold: true });
    assert.equal(result.ready, false);
    if (!result.ready) assert.match(result.reason, /source revision is empty/u);
  });
});

void test("held readiness names a source revision mismatch", readinessOptions, async (context) => {
  await readinessFixture(async (inputs) => {
    const server = createServer((request, response) => request.url === "/source-sha.txt"
      ? response.end("other-release\n")
      : response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "ok", updateHold: true, accessVerification: "local" })));
    context.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    await mkdir(inputs.config.sidecar.webBuildDirectory!, { recursive: true });
    await writeFile(join(inputs.config.sidecar.webBuildDirectory!, "source-sha.txt"), "held-release\n");
    const config = { ...inputs.config, sidecar: { ...inputs.config.sidecar, bindHost: "127.0.0.1", port: (server.address() as { port: number }).port } };
    let stop = () => {};
    let retries = 0;
    const clock = { now: () => 0, schedule: (callback: () => void) => { stop = callback; return () => {}; },
      wait: (_milliseconds: number, signal: AbortSignal) => signal.aborted ? Promise.resolve()
        : new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })) };
    const waitForRetry = () => { retries += 1; if (retries >= 3) stop(); return Promise.resolve(); };
    const result = await checkHostReadiness({ ...inputs, config, services: [], updateHold: true, clock, waitForRetry });
    assert.equal(result.ready, false);
    if (!result.ready) assert.match(result.reason, /source revision mismatch/u);
  });
});

void test("host readiness uses the numeric IPv6 authority and passphrase for its feed", readinessOptions, async (context) => {
  await readinessFixture(async (inputs) => {
    const server = createServer((request, response) => response.end(request.url === "/" ? "index" : '{"accessVerification":"local"}'));
    context.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
    server.listen(0, "::1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    await mkdir(inputs.config.sidecar.webBuildDirectory!, { recursive: true });
    await writeFile(join(inputs.config.sidecar.webBuildDirectory!, "index.html"), "index");
    const sidecar = { ...inputs.config.sidecar, bindHost: "::1", port };
    const sockets = new WebSocketServer({ server, handleProtocols: () => SIDECAR_AUTH_SUBPROTOCOL });
    context.after(() => {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
    });
    const upgrade = Promise.withResolvers<{ host: string | undefined; protocols: string | undefined }>();
    sockets.on("connection", (socket, request) => {
      upgrade.resolve({ host: request.headers.host, protocols: request.headers["sec-websocket-protocol"] });
      socket.once("message", (bytes) => {
        const hello = JSON.parse(decodeSocketText(bytes)) as { type: string; requestId: string };
        assert.equal(hello.type, "hello");
        socket.send(JSON.stringify({ type: "hello.ack", requestId: hello.requestId, protocolVersion: PROTOCOL_VERSION_MAX, protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [], ownerId: "readiness-program" }));
        socket.once("message", (subscription) => {
          assert.equal((JSON.parse(decodeSocketText(subscription)) as { type: string }).type, "agent.feed.subscribe");
          socket.send(JSON.stringify(hostReporting({ claude: "present", codex: "present" })));
        });
      });
    });
    const result = await checkHostReadiness({ ...inputs, config: { ...inputs.config, sidecar }, services: [],
      waitForRetry: () => Promise.reject(new Error("Readiness did not reach the feed")) });
    assert.deepEqual(result, { ready: true });
    const { host, protocols } = await upgrade.promise;
    assert.equal(host, `[::1]:${port}`);
    const expectedToken = SIDECAR_TOKEN_SUBPROTOCOL_PREFIX + Buffer.from(sidecar.authToken.reveal()).toString("base64url");
    assert.ok(protocols?.split(",").map(value => value.trim()).includes(expectedToken), "The feed presents the configured passphrase");
    assert.ok(protocols?.split(",").map(value => value.trim()).includes(SIDECAR_AUTH_SUBPROTOCOL));
  });
});
