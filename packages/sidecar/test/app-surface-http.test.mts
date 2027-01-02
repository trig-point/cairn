import assert from "node:assert/strict";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { request, Server as HttpsServer } from "node:https";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { connect as connectTls } from "node:tls";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import WebSocket from "ws";
import { LOCAL_SIGN_IN_CODE_PATH, LOCAL_SIGN_IN_HEADER, LOCAL_SIGN_IN_PATH, PERSON_CHECK_PROOF_HEADER, SIDECAR_AUTH_SUBPROTOCOL } from "@cairn/contract";
import { APP_KEY_PREFIX, APP_SURFACE_SCHEMAS } from "@cairn/contract/app-surface";
import { APP_SETTINGS_SCHEMAS, ConfigResolutionError, configSchema } from "@cairn/contract/config";
import { securePrivateDirectory, withSharedPowerShell } from "@cairn/host-service";
import { mintAppKey } from "../src/app-surface/auth.ts";
import { openAppSurfaceStore } from "../src/app-surface/store.ts";
import { mountAppSurface } from "../src/app-surface/http.ts";
import { composeSidecar } from "../src/compose.ts";
import { CorpusReadRouter } from "../src/corpus-read/index.ts";
import { CompositionFeedServer } from "./composition-daemon-server.mts";
import { useTemporaryStateHome } from "./private-file-fixtures.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";
import { ACCESS_AUDIENCE_TAG, ACCESS_TEAM_DOMAIN, ALLOWED_ORIGIN, closeTestSidecar, localPageCredentials, rawUpgrade,
  sidecarConfig, startHandshakeTestSidecar, TEST_HANG_CEILING_MILLISECONDS, VALID_TOKEN, withTestDeadline } from "./helpers.mts";
import { startSidecar, type SidecarAddress, type SidecarConfig, type StartSidecarOptions } from "../src/sidecar.ts";
const settings = "/api/settings/app-surface";
const capabilities = "/api/app/v1/capabilities";
const corpus = "/api/app/v1/corpus";
const operator = `operator@${ACCESS_TEAM_DOMAIN}`;
const appAudience = "abcd".repeat(16);
const assertion = "cf-access-jwt-assertion";
const signedAt = new Date("2026-01-01T00:00:00Z"), at = signedAt.toISOString();
const section = { name: "Public", allowedPrefixes: ["public"] };
const definition = (appId: string, corpusGrants: object[] = []) => ({ appId, name: appId, definitionVersion: 1,
  kind: "claude", model: "sonnet", effort: "low", systemPrompt: "Help", tools: [], corpusGrants,
  limits: { maxBodyBytes: APP_SETTINGS_SCHEMAS.maxBodyBytes * 2, maxContextNoteBytes: 1024, maxConcurrentTurns: 1,
    maxToolCalls: 3, turnTimeoutMs: 1000, questionTimeoutMs: 1000, idleStopMs: 1000 } });
async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-app-http-"));
  const store = await openAppSurfaceStore(join(directory, "private", "fleet"));
  const handles: Awaited<ReturnType<typeof startHandshakeTestSidecar>>[] = [];
  context.after(async () => {
    try { for (const handle of handles) await closeTestSidecar(handle); }
    finally { store.close(); await rm(directory, { recursive: true, force: true }); }
  });
  await writeFile(join(directory, "index.html"), "<!doctype html><title>Static fallback</title>");
  const pair = await generateKeyPair("RS256", { extractable: true });
  const sign = (audience: string, service: boolean) => new SignJWT(service ? { type: "app", common_name: "test" } : { type: "app", email: operator })
    .setIssuer(`https://${ACCESS_TEAM_DOMAIN}`).setAudience(audience).setExpirationTime("5m").setProtectedHeader({ alg: "RS256" }).sign(pair.privateKey);
  const access = { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: ACCESS_AUDIENCE_TAG, operatorEmail: operator };
  const config = { ...sidecarConfig(), access, appAccess: { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: appAudience } };
  const start = async (override: StartSidecarOptions = {}, settingsConfig: SidecarConfig = config) => {
    const handle = await startHandshakeTestSidecar({ ...settingsConfig, webBuildDirectory: directory }, {
      accessKeySet: createLocalJWKSet({ keys: [await exportJWK(pair.publicKey)] }), appSurface: mountAppSurface({ loadStore: () => store }), ...override });
    handles.push(handle);
    return handle;
  };
  return { directory, store, start, operatorHeaders: { [assertion]: await sign(ACCESS_AUDIENCE_TAG, false), origin: ALLOWED_ORIGIN },
    appHeaders: { [assertion]: await sign(appAudience, true) }, mainService: await sign(ACCESS_AUDIENCE_TAG, true) };
}
function http(port: number, defaultHeaders: Record<string, string> = {}, origin = `http://127.0.0.1:${port}`) {
  return (path: string, method = "GET", body?: object, headers: Record<string, string> = {}) =>
    fetch(origin + path, { method, signal: AbortSignal.timeout(TEST_HANG_CEILING_MILLISECONDS),
      headers: { ...defaultHeaders, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
function seed(store: Awaited<ReturnType<typeof openAppSurfaceStore>>, appId: string, grants: object[] = []) {
  assert.ok(store.addDefinition({ appId, definitionVersion: 1, grantVersion: 1, definitionJson: JSON.stringify(definition(appId, grants)), createdAt: at, updatedAt: at }));
  const minted = mintAppKey(store, appId, "test", signedAt);
  assert.ok(minted); return minted.key;
}
async function tlsFiles(directory: string) {
  const privateDir = join(directory, "tls");
  await securePrivateDirectory(privateDir);
  const certPath = join(privateDir, "cert.pem"), keyPath = join(privateDir, "key.pem");
  const encodedCert = await readFile(new URL("fixtures/app-listener-cert.b64", import.meta.url), "utf8");
  const cert = new X509Certificate(Buffer.from(encodedCert, "base64")).toString();
  const encodedPkcs8 = await readFile(new URL("fixtures/app-listener-pkcs8.b64", import.meta.url), "utf8");
  const key = createPrivateKey({ key: Buffer.from(encodedPkcs8, "base64"), format: "der", type: "pkcs8" }).export({ format: "pem", type: "pkcs8" });
  const writePrivate = (path: string, data: string | Buffer) => writeFile(path, data, { mode: 0o600 });
  await writePrivate(certPath, cert);
  await writePrivate(keyPath, key);
  return { cert, key, writePrivate, config: { bindHost: "127.0.0.1", port: 0, certPath, keyPath } };
}
function httpsCall(address: SidecarAddress, ca: string, path: string, headers: Record<string, string>, method = "GET") {
  type Body = { error?: { code: string }; appId?: string };
  return new Promise<{ status: number | undefined; headers: Record<string, unknown>; body: Body }>((resolve, reject) => {
    const client = request({ hostname: address.host, port: address.port, path, method, ca, headers, agent: false,
      signal: AbortSignal.timeout(TEST_HANG_CEILING_MILLISECONDS) }, response => {
      let body = "";
      response.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; });
      response.once("error", reject);
      response.once("end", () => {
        try { resolve({ status: response.statusCode, headers: response.headers, body: JSON.parse(body) as Body }); }
        catch (error) { reject(new Error(`Expected JSON for ${path}`, { cause: error })); }
      });
    });
    client.once("error", reject);
    client.once("upgrade", (_response, socket) => { socket.destroy(); reject(new Error("Unexpected protocol upgrade")); });
    client.end();
  });
}
function observeAppListener(context: TestContext, observe: (server: HttpsServer) => void): void {
  const listen = Reflect.get(HttpsServer.prototype, "listen") as (this: HttpsServer, port: number, host: string) => HttpsServer;
  context.mock.method(HttpsServer.prototype, "listen", function (this: HttpsServer, port: number, host: string) {
    observe(this);
    return listen.call(this, port, host);
  });
}
await withSharedPowerShell(async () => {
  await test("direct local startup refuses a non-loopback operator bind with app TLS enabled", async context => {
    const world = await fixture(context);
    const tls = await tlsFiles(world.directory);
    const config = { ...sidecarConfig({ authToken: VALID_TOKEN }), hostMode: "local" as const,
      bindHost: "0.0.0.0", appListener: tls.config };
    await assert.rejects(async () => {
      const handle = await startSidecar(config, { appSurface: mountAppSurface({ loadStore: () => world.store }) });
      await closeTestSidecar(handle);
    }, { name: ConfigResolutionError.name, message: /bindHost/u });
  });
  await test("a rejected raw TLS upgrade closes its socket and leaves the app listener running", async context => {
    const world = await fixture(context);
    const tls = await tlsFiles(world.directory);
    const peer = new Promise<Socket>(resolve => {
      observeAppListener(context, listener => listener.once("connection", resolve));
    });
    const handle = await world.start({}, { ...sidecarConfig(), hostMode: "local", appListener: tls.config });
    const address = handle.appAddress;
    assert.ok(address);
    const client = connectTls({ ...address, ca: tls.cert, allowHalfOpen: true });
    context.after(() => { client.destroy(); });
    let response = "";
    client.setEncoding("utf8").on("data", (chunk: string) => { response += chunk; });
    const closed = peer.then(socket => once(socket, "close"));
    await withTestDeadline(Promise.all([
      once(client, "secureConnect").then(() => {
        client.write(`GET /ws HTTP/1.1\r\nHost: ${address.host}:${address.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
      }),
      once(client, "end"),
      closed,
    ]), "rejected upgrade response and server socket close");
    assert.match(response, /^HTTP\/1\.1 404 /u);
    assert.equal((await httpsCall(address, tls.cert, capabilities, {})).status, 401);
  });
  await test("an occupied app port rolls back both listener lifecycles before startup rejects", async context => {
    const world = await fixture(context);
    const tls = await tlsFiles(world.directory);
    const occupied = createServer().listen(0, tls.config.bindHost);
    context.after(() => new Promise<void>(resolve => { occupied.close(() => resolve()); }));
    await withTestDeadline(once(occupied, "listening"), "occupied app port");
    const address = occupied.address();
    assert.ok(address && typeof address !== "string");
    let appClosed = false;
    observeAppListener(context, listener => listener.once("close", () => { appClosed = true; }));
    const operator = await world.start();
    const operatorPort = operator.address.port;
    await closeTestSidecar(operator);
    const config = { ...sidecarConfig({ port: operatorPort }), hostMode: "local" as const, appListener: { ...tls.config, port: address.port } };
    await assert.rejects(world.start({}, config), { code: "EADDRINUSE", port: address.port });
    assert.equal((await world.start({}, sidecarConfig({ port: operatorPort }))).address.port, operatorPort);
    assert.equal(appClosed, true);
  });
  await test("composition returns the bound address of an ephemeral app TLS listener", async context => {
    const directory = await mkdtemp(join(tmpdir(), "cairn-app-compose-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const tls = await tlsFiles(directory);
    const socketAddress = socketFixtureAddress(process.platform);
    const daemon = new CompositionFeedServer(socketAddress.socketPath);
    context.after(() => daemon.close());
    await useTemporaryStateHome(context);
    await daemon.ready();
    const config = configSchema.parse({
      sidecar: { ...sidecarConfig(), authToken: null, hostMode: "local", appListener: tls.config },
      daemon: { baseUrl: "http://127.0.0.1:4000", stateFeedUrl: socketAddress.socketUrl, nodeId: "node-compose" },
      lease: { ttlMilliseconds: 10_000 },
      attach: { maxQueueBytes: 262_144, stalledSendTimeoutMilliseconds: 2000, maxFrameRingBytes: 524_288, rebaselineTimeoutMilliseconds: 5000 },
      input: { daemonCallDeadlineMilliseconds: 200, maxReplyFrameBytes: 65_536, deliveryTimeoutMilliseconds: 500, pollIntervalMilliseconds: 10, observationLines: 40 },
      spawn: { startTimeoutMilliseconds: 60_000, readinessTimeoutMilliseconds: 30_000, daemonCallTimeoutMilliseconds: 10_000 },
      kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5000 },
      feed: { heartbeatSilenceMilliseconds: 2000, heartbeatIntervalMilliseconds: 1000 },
      paths: { sessionRoot: directory, corpusRoot: directory },
      tunnel: { name: "cairn" },
    });
    const sidecar = await composeSidecar(config);
    try {
      assert.equal(sidecar.appAddress?.host, tls.config.bindHost);
      assert.ok(sidecar.appAddress.port > 0);
      assert.equal((await httpsCall(sidecar.appAddress, tls.cert, capabilities, {})).status, 401);
    } finally {
      await closeTestSidecar(sidecar);
    }
  });
  await test("app TLS startup refuses missing, malformed and exposed PEM files", async context => {
    const world = await fixture(context);
    const tls = await tlsFiles(world.directory);
    const start = (appListener = tls.config) => world.start({}, { ...sidecarConfig(), hostMode: "local", appListener });
    await assert.rejects(start({ ...tls.config, bindHost: "0.0.0.0", keyPath: "" }), /appListener\.keyPath/u);
    for (const [path, bytes] of [[tls.config.certPath, tls.cert], [tls.config.keyPath, tls.key]] as const) {
      await rm(path);
      await assert.rejects(start(), /app listener TLS/iu);
      if (process.platform !== "win32") {
        await symlink(path === tls.config.certPath ? tls.config.keyPath : tls.config.certPath, path);
        await assert.rejects(start(), /app listener TLS/iu);
        await rm(path);
      }
      await tls.writePrivate(path, "not PEM");
      await assert.rejects(start(), /app listener TLS/iu);
      await tls.writePrivate(path, bytes);
      if (process.platform !== "win32") {
        for (const mode of [0o640, 0o644]) {
          await chmod(path, mode);
          await assert.rejects(start(), /app listener TLS/iu);
        }
        await chmod(path, 0o600);
      }
    }
  });
  await test("the app TLS listener serves scoped keys, refuses operator routes and closes pending TLS sockets", async context => {
    const world = await fixture(context);
    const tls = await tlsFiles(world.directory);
    const handle = await world.start({}, { ...sidecarConfig(), hostMode: "local", appListener: tls.config });
    const address = handle.appAddress;
    assert.ok(address);
    const headers = { ...bearer(seed(world.store, "app")), origin: ALLOWED_ORIGIN };
    const call = (path: string, extra = {}, method = "GET") => httpsCall(address, tls.cert, path, { ...headers, ...extra }, method);
    const accepted = await call(capabilities);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.appId, "app");
    assert.equal((await httpsCall(address, tls.cert, capabilities, {})).status, 401);
    assert.equal((await call(capabilities, {}, "OPTIONS")).status, 405);
    for (const answer of [await call("/api/app/v2/capabilities"), await call(capabilities, { "x-harborwall-contract-version": "2" })]) {
      assert.equal(answer.status, 400);
      assert.equal(answer.body.error?.code, "unsupported_contract_version");
    }
    for (const path of [settings, "/api%2Fsettings/app-surface", "/api%5Csettings/app-surface",
      "/api/app/v1/../../settings/app-surface", "/api/app/v1/%2e%2e/settings/app-surface",
      "/api//settings/app-surface", "/API/Settings/app-surface", "/WS", "/ws", "/healthz", "/", "/index.html"]) {
      const answer = await call(path);
      assert.equal(answer.status, 404, path);
      assert.equal(answer.body.error?.code, "not_found");
      assert.equal(answer.headers["content-security-policy"], "frame-ancestors 'none'");
      assert.equal(answer.headers["cache-control"], "no-store");
      assert.equal(answer.headers["x-content-type-options"], "nosniff");
      assert.ok(Object.keys(answer.headers).every(name => !name.startsWith("access-control-")));
    }
    for (const path of ["/ws", capabilities]) {
      assert.equal((await call(path, { connection: "Upgrade", upgrade: "websocket" })).status, 404);
    }
    assert.equal((await http(handle.address.port)(capabilities, "GET", undefined, headers)).status, 404);
    await assert.rejects(http(address.port)(capabilities, "GET", undefined, headers), /fetch failed/u);
    const pending = connect(address.port, address.host);
    context.after(() => { pending.destroy(); });
    const closed = new Promise<void>((resolve, reject) => {
      pending.once("close", () => resolve());
      pending.once("error", (error: NodeJS.ErrnoException) => { if (error.code !== "ECONNRESET") reject(error); });
    });
    await withTestDeadline(once(pending, "connect"), "TCP connection before TLS handshake");
    await closeTestSidecar(handle);
    await withTestDeadline(closed, "pending TLS socket closed");
    await assert.rejects(call(capabilities), { code: "ECONNREFUSED" });
  });
  await test("sidecar close waits for operator HTTP when sign-in cleanup rejects", async context => {
    const directory = await mkdtemp(join(tmpdir(), "cairn-app-close-"));
    const failure = new Error("Sign-in retry cancellation failed");
    const canceled = Promise.withResolvers<void>();
    const config = sidecarConfig({ authToken: VALID_TOKEN });
    let retryScheduled = false;
    context.after(() => rm(directory, { recursive: true, force: true }));
    const handle = await startHandshakeTestSidecar(config, { localSignIns: {
      path: join(directory, "sign-ins.json"),
      write: () => Promise.reject(new Error("Sign-in store unavailable")),
      timer: () => {
        retryScheduled = true;
        return () => { canceled.resolve(); throw failure; };
      },
    } });
    context.after(() => handle.close().catch((error: unknown) => { assert.equal(error, failure); }));
    const issued = await http(handle.address.port)(LOCAL_SIGN_IN_CODE_PATH, "POST", undefined, bearer(VALID_TOKEN));
    assert.equal(issued.status, 200);
    const { origin, code } = await issued.json() as { origin: string; code: string };
    const refused = await http(handle.address.port, { origin }, origin)(LOCAL_SIGN_IN_PATH, "POST", { code });
    assert.equal(refused.status, 503);
    await refused.text();
    assert.equal(retryScheduled, true);

    const pending = httpRequest(origin + LOCAL_SIGN_IN_PATH, { method: "POST", agent: false,
      headers: { origin, expect: "100-continue", "content-length": 2, "content-type": "application/json" } });
    let settled = false;
    const continued = once(pending, "continue");
    const response = Promise.allSettled([new Promise<void>((resolve, reject) => {
      pending.once("response", reply => { reply.resume(); resolve(); });
      pending.once("error", reject);
    })]);
    pending.flushHeaders();
    try {
      await withTestDeadline(continued, "operator HTTP request accepted");
      const closed = handle.close().then(() => { settled = true; }, (error: unknown) => { settled = true; return error; });
      await withTestDeadline(canceled.promise, "sign-in retry canceled");
      await setImmediate();
      assert.equal(settled, false, "close must wait for the open HTTP request");
      pending.end("{}");
      const [reply] = await withTestDeadline(response, "operator HTTP response");
      if (reply?.status === "rejected") throw reply.reason;
      assert.equal(reply?.status, "fulfilled");
      assert.equal(await withTestDeadline(closed, "sidecar close"), failure);
    } finally {
      pending.destroy();
    }
  });
  await test("app transport separates credentials and refuses noncanonical and unmounted paths", async context => {
    const world = await fixture(context), handle = await world.start({
      appSurface: mountAppSurface({ loadStore: () => world.store, mountConversationRoutes: false }),
    }), call = http(handle.address.port);
    const key = seed(world.store, "app");
    assert.equal((await call("/assets-missing")).status, 200);
    for (const path of ["/api/app/unknown", "/api/app/v1/conversations", "/API/App/v1/capabilities", "/api%2fapp/v1/capabilities", settings + "/Apps/"]) {
      const answer = await call(path, "GET", undefined, { ...world.appHeaders, ...bearer(key) });
      assert.equal(answer.status, 404, path);
      assert.equal(answer.headers.get("content-security-policy"), "frame-ancestors 'none'");
      assert.equal(answer.headers.get("cache-control"), "no-store");
      assert.equal(answer.headers.get("x-content-type-options"), "nosniff");
      assert.equal([...answer.headers.keys()].some(name => name.startsWith("access-control-")), false);
      assert.equal((await answer.json() as {error: {code: string}}).error.code, "not_found");
    }
    assert.equal((await call(capabilities, "OPTIONS", undefined, { origin: ALLOWED_ORIGIN, ...world.appHeaders })).status, 405);
    assert.equal((await call(capabilities, "GET", undefined, { ...bearer(key), [assertion]: world.mainService })).status, 404);
    assert.equal((await call(capabilities, "GET", undefined, world.operatorHeaders)).status, 404);
    for (const [path, header] of [["/api/app/v2/capabilities", "1"], [capabilities, "2"]] as const) {
      const answer = await call(path, "GET", undefined, { ...world.appHeaders, "x-harborwall-contract-version": header });
      assert.equal(answer.status, 400);
      assert.equal((await answer.json() as {error: {code: string}}).error.code, "unsupported_contract_version");
    }
    assert.equal((await call(capabilities, "GET", undefined, world.appHeaders)).status, 401);
    assert.equal((await call(settings + "/apps", "GET", undefined, { ...world.operatorHeaders, ...bearer(key) })).status, 401);
    assert.equal((await call(settings + "/apps", "GET", undefined, world.appHeaders)).status, 403);
    for (const path of ["/api%2Fsettings/app-surface/apps", "/api%5Csettings/app-surface/apps", "/api/app/%2e%2e/settings/app-surface/apps", "/%2Fws", "/%5cws", "/api/../ws", "/WS"]) {
      const raw = await rawUpgrade(handle, { path, headers: [`Authorization: Bearer ${key}`, `${assertion}: ${world.appHeaders[assertion]}`] });
      assert.match(raw, /^HTTP\/1\.1 404 /u, path);
    }
    assert.match(await rawUpgrade(handle, { headers: [`Origin: ${ALLOWED_ORIGIN}`, `Authorization: Bearer ${key}`] }), /^HTTP\/1\.1 400 /u);
    const socket = new WebSocket(`ws://127.0.0.1:${handle.address.port}/ws`, [SIDECAR_AUTH_SUBPROTOCOL], { origin: ALLOWED_ORIGIN, headers: world.appHeaders });
    try {
      const message = await withTestDeadline(new Promise<string>((resolve, reject) => {
        socket.once("error", reject);
        socket.once("message", payload => resolve(Buffer.isBuffer(payload) ? payload.toString("utf8") : ""));
      }), "Access refusal");
      assert.match(message, /access-assertion-invalid/u);
    } finally { socket.terminate(); }
  });
  await test("app settings lock writes behind sign-in, origin and person-check and scope key IDs", async context => {
    const world = await fixture(context), handle = await world.start(), save = http(handle.address.port, world.operatorHeaders);
    assert.equal((await save(settings + "/sections/public", "PUT", section, { origin: "null" })).status, 403);
    assert.equal((await save(settings + "/sections/public", "PUT", section)).status, 200);
    assert.deepEqual(await (await save(settings + "/sections/public")).json(), { sectionId: "public", ...section, includedPaths: [], excludedPrefixes: [] });
    assert.equal((await save(settings + "/sections/public", "DELETE")).status, 200);
    assert.equal((await save(settings + "/apps/import", "POST", { ...definition("first"), modelBaseUrl: ALLOWED_ORIGIN })).status, 400);
    assert.equal((await save(settings + "/apps/import", "POST", definition("first", [{ sectionId: "public", access: "read" }]))).status, 200);
    assert.equal((await save(settings + "/apps/second", "PUT", definition("second"))).status, 200);
    const minted = await save(settings + "/apps/first/keys", "POST", { label: "operator" });
    assert.equal(minted.status, 201);
    const { key, keyId } = await minted.json() as { key: string; keyId: string };
    assert.ok(key.startsWith(APP_KEY_PREFIX));
    for (const method of ["GET", "DELETE"]) assert.equal((await save(settings + "/apps/second/keys/" + keyId, method)).status, 404);
    const listing = await (await save(settings + "/apps/first/keys")).text();
    assert.ok(listing.includes(keyId));
    assert.ok(!listing.includes(APP_KEY_PREFIX) && !listing.includes("secretSha256"));
    assert.equal((await save(settings + "/apps/first/keys/" + keyId, "DELETE")).status, 200);
    assert.equal((await http(handle.address.port, { ...world.appHeaders, ...bearer(key) })(capabilities)).status, 401);
    assert.equal((await save(settings + "/apps/first", "PUT", { ...definition("first"), definitionVersion: 2 })).status, 200);
    assert.equal((await save(settings + "/apps/first", "DELETE")).status, 200);
    assert.equal((await save(settings + "/apps/import", "POST", { ...definition("first"), definitionVersion: 3 })).status, 200);
    assert.equal(world.store.getDefinition("first")?.grantVersion, 2);
    const misconfigured = await world.start({ personWebOrigin: ALLOWED_ORIGIN });
    assert.equal((await http(misconfigured.address.port, world.operatorHeaders)(settings + "/sections/no", "PUT", section)).status, 403);
    const local = await world.start({ localSignIns: { path: join(world.directory, "sign-ins.json"), personCheckPath: join(world.directory, "person.json") } },
      { ...sidecarConfig({ authToken: VALID_TOKEN }), hostMode: "local", localPersonCheckWithoutAuthenticator: true });
    const { origin, signIn } = await localPageCredentials(local.address.port, VALID_TOKEN);
    const localSave = http(local.address.port, { origin, [LOCAL_SIGN_IN_HEADER]: signIn }, origin);
    assert.equal((await localSave(capabilities)).status, 404);
    assert.equal((await localSave(settings + "/sections/local", "PUT", section, { [PERSON_CHECK_PROOF_HEADER]: "malformed" })).status, 403);
    assert.equal((await localSave(settings + "/sections/local", "PUT", section)).status, 200);
  });
  await test("operators can create, replace and revoke an independent key", async context => {
    const world = await fixture(context), handle = await world.start(), save = http(handle.address.port, world.operatorHeaders);
    const keysPath = settings + "/keys", name = "Corpus client";
    assert.deepEqual(await (await save(keysPath)).json(), { keys: [] });
    assert.equal((await save(keysPath, "POST", {})).status, 400);
    assert.equal((await save(keysPath, "POST", { name, corpus: "write" })).status, 400);
    assert.equal((await save(keysPath, "POST", { name, topics: [" "] })).status, 400);
    assert.equal((await save(keysPath, "POST", { name, expiresAt: at })).status, 400);
    assert.equal((await http(handle.address.port)(keysPath, "POST", { name })).status, 403);
    const minted = await save(keysPath, "POST", { name });
    assert.equal(minted.status, 201);
    const { key, keyId, createdAt } = await minted.json() as { key: string; keyId: string; createdAt: string };
    assert.ok(key.startsWith(APP_KEY_PREFIX));
    const keyPath = keysPath + "/" + keyId;
    const defaults = { kind: "readable", keyId, name, agent: false, corpus: "none", topics: [], models: [], expiresAt: null,
      createdAt, lastUsedAt: null, revokedAt: null };
    assert.deepEqual(await (await save(keyPath)).json(), defaults);
    const settingsUpdate = { name: "Renamed", agent: true, corpus: "read-write", topics: ["public"], models: ["sonnet"],
      expiresAt: "2099-01-01T00:00:00.000Z" };
    assert.equal((await save(keyPath, "PUT", settingsUpdate, { origin: "null" })).status, 403);
    const misconfigured = await world.start({ personWebOrigin: ALLOWED_ORIGIN });
    const blocked = http(misconfigured.address.port, world.operatorHeaders);
    assert.equal((await blocked(keyPath, "PUT", settingsUpdate)).status, 403);
    assert.equal((await blocked(keyPath, "DELETE")).status, 403);
    assert.equal((await save(keyPath, "PUT", settingsUpdate)).status, 200);
    assert.deepEqual(await (await save(keysPath)).json(), { keys: [{ ...defaults, ...settingsUpdate }] });
    assert.equal((await save(keyPath, "PUT", { name })).status, 200);
    assert.deepEqual(await (await save(keyPath)).json(), defaults);
    assert.equal((await http(handle.address.port)(keyPath, "DELETE")).status, 403);
    assert.equal((await save(keyPath, "DELETE")).status, 200);
    const revoked = await (await save(keyPath)).json() as { revokedAt: string; [key: string]: unknown };
    assert.ok(Number.isFinite(Date.parse(revoked.revokedAt)));
    assert.deepEqual(revoked, { ...defaults, revokedAt: revoked.revokedAt });
    assert.equal((await save(keyPath, "PUT", settingsUpdate)).status, 404);
    assert.equal((await save(keyPath, "DELETE")).status, 404);
  });
  await test("managed keys are refused on every app route while legacy keys still work", async context => {
    const world = await fixture(context), handle = await world.start();
    const legacy = seed(world.store, "legacy");
    const save = http(handle.address.port, world.operatorHeaders);
    const minted = await save(settings + "/keys", "POST", { name: "Managed", agent: true, corpus: "read-write",
      topics: ["public"], models: ["sonnet"] });
    assert.equal(minted.status, 201);
    const { key } = await minted.json() as { key: string };
    const call = http(handle.address.port, world.appHeaders);
    const chats = "/api/app/v1/conversations", chat = chats + "/chat";
    for (const [method, path] of [
      ["GET", capabilities], ["POST", corpus + "/search"], ["GET", corpus + "/doc"], ["GET", corpus + "/list"],
      ["GET", chats], ["POST", chats], ["GET", chat], ["DELETE", chat],
      ["GET", chat + "/events"], ["POST", chat + "/turns"], ["POST", chat + "/turns/turn/stop"],
      ["POST", chat + "/tool-results/call"], ["POST", chat + "/questions/question/answer"],
    ] as const) {
      const response = await call(path, method, undefined, bearer(key));
      assert.equal(response.status, 401, `${method} ${path}`);
      assert.equal((await response.json() as { error: { code: string } }).error.code, "invalid_api_key");
    }
    assert.equal((await call(capabilities, "GET", undefined, bearer(legacy))).status, 200);
  });
  await test("photo definition import requires the photo switch", async context => {
    const world = await fixture(context), disabled = await world.start();
    const enabled = await world.start({ appSurface: mountAppSurface({ loadStore: () => world.store, photoUploads: true }) });
    const off = http(disabled.address.port, world.operatorHeaders), on = http(enabled.address.port, world.operatorHeaders);
    const body = { ...definition("photo-app"), images: { maxCount: 1, maxBytes: 100, mediaTypes: ["image/jpeg"] } };
    const importPath = settings + "/apps/import", listPath = settings + "/apps";
    const refusal = await off(importPath, "POST", body);
    assert.equal(refusal.status, 400);
    assert.deepEqual(await refusal.json(), { error: "Invalid request" });
    assert.deepEqual(await (await off(listPath)).json(), { apps: [] });
    assert.equal((await on(importPath, "POST", body)).status, 200);
    assert.deepEqual(await (await on(listPath)).json(), { apps: [body] });
  });
  await test("capabilities and corpus reads share an app budget and relay only saved sections", async context => {
    const world = await fixture(context), sectionIds = ["public", "second"];
    const key = seed(world.store, "app", sectionIds.map(sectionId => ({ sectionId, access: "read" })));
    const other = mintAppKey(world.store, "app", "second", signedAt), third = mintAppKey(world.store, "app", "third", signedAt);
    assert.ok(other && third);
    const noGrants = seed(world.store, "empty");
    for (const sectionId of sectionIds) world.store.putSection({ sectionId, name: sectionId, allowedPrefixesJson: JSON.stringify([sectionId]),
      includedPathsJson: "[]", excludedPrefixesJson: JSON.stringify([`${sectionId}/private`]), createdAt: at, updatedAt: at });
    const canonicalNodeId = "host", leg = {}, router = new CorpusReadRouter({ canonicalNodeId });
    const doc = { path: "public/note.md", h1: "Note", mtimeMs: 0 };
    let visits = 0, connected = true, revoke = false;
    const handle = await world.start({ appSurface: mountAppSurface({ loadStore: () => world.store, canonicalNodeId,
      rateLimits: { failures: { max: 30, milliseconds: 1_000_000_000 }, requests: { max: 9, milliseconds: 1_000_000_000 } },
      readCorpusSection: (appId, scope, request) => router.relaySection(appId, scope, request, () => connected ? ({ leg, corpusSectionRead: true, send(frame) {
        assert.ok("scope" in frame);
        const sectionId = scope.allowedPrefixes[0]!;
        assert.ok(sectionIds.includes(sectionId));
        assert.deepEqual(frame.scope, { canonicalNodeId, allowedPrefixes: [sectionId], includedPaths: [], excludedPrefixes: [`${sectionId}/private`] });
        assert.equal(Object.hasOwn(frame.arguments, "scope"), false);
        visits++;
        if (revoke && sectionId === "public") assert.ok(world.store.revokeKey(appId, other.keyId, at));
        const body = frame.type === "corpus.section.search" ? { hits: [], searchMode: "keyword-only" }
          : frame.type === "corpus.section.list" ? { docs: [{ ...doc, path: `${sectionId}/note.md` }, { ...doc, path: `${sectionId}/other.md` }].slice(0, frame.arguments.limit) }
            : { ...doc, content: APP_KEY_PREFIX + "test", redactions: 0 };
        router.replyReceived(leg, { type: "connector.corpus.serve.reply", requestId: frame.requestId,
          result: { outcome: "answered", isError: false, text: JSON.stringify(body) } });
        return true;
      } }) : undefined),
    }) });
    const app = http(handle.address.port, { ...world.appHeaders, ...bearer(key) });
    const read = APP_SURFACE_SCHEMAS.capabilities.parse(await (await app(capabilities)).json());
    assert.equal(read.limits.maxBodyBytes, APP_SETTINGS_SCHEMAS.maxBodyBytes);
    assert.deepEqual(read.capabilities, { agent: false, questions: false, toolCallbacks: false, stop: false, resume: false, images: false, corpus: true });
    assert.equal((await app(corpus + "/search", "POST", { query: "note", scope: { allowedPrefixes: ["private"] } },
      { "content-type": "application/json; charset=utf-8" })).status, 200);
    assert.deepEqual(await (await app(corpus + "/list?limit=1")).json(), { docs: [doc] });
    assert.deepEqual(await (await app(corpus + "/list?limit=2")).json(), { docs: [doc, { ...doc, path: "second/note.md" }] });
    const secret = await app(corpus + "/doc?path=public/note.md");
    assert.deepEqual([secret.status, await secret.text()], [500, ""]);
    assert.equal((await app(corpus + "/search", "POST", { query: "note", regex: true })).status, 400);
    const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(APP_SETTINGS_SCHEMAS.maxBodyBytes + 1)); controller.close(); } });
    assert.equal((await fetch(`http://127.0.0.1:${handle.address.port}${corpus}/search`, {
      method: "POST", headers: { ...world.appHeaders, ...bearer(key), "content-type": "application/json" },
      body: stream, duplex: "half", signal: AbortSignal.timeout(TEST_HANG_CEILING_MILLISECONDS),
    } as RequestInit)).status, 413);
    connected = false;
    assert.equal((await app(corpus + "/list")).status, 503);
    connected = true; revoke = true;
    assert.equal((await app(corpus + "/list", "GET", undefined, bearer(other.key))).status, 401);
    assert.equal((await app(capabilities, "GET", undefined, bearer(third.key))).status, 429);
    assert.equal((await app(corpus + "/list", "GET", undefined, bearer(noGrants))).status, 403);
    assert.equal(visits, 9);
  });
});
