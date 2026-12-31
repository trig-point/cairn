import assert from "node:assert/strict";
import test from "node:test";
import { PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_HEALTHZ_PATH, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX } from "@cairn/contract";
import { ConfigResolutionError } from "@cairn/contract/config";
import { runClientHello } from "../src/handshake/hello.ts";
import { SIDECAR_VERSION, type SidecarConfig, type SidecarConnection } from "../src/sidecar.ts";
import {
  ALLOWED_ORIGIN,
  closeTestSidecar,
  openWebSocket,
  rawUpgrade,
  sidecarConfig,
  startHandshakeTestSidecar,
  startTestSidecar,
  VALID_TOKEN,
  withTestDeadline,
} from "./helpers.mts";

void test("an upgrade still being authorized when close starts is refused with 503", async () => {
  const keySetCalled = Promise.withResolvers<void>();
  const keySetAnswer = Promise.withResolvers<never>();
  const handle = await startHandshakeTestSidecar(sidecarConfig({ access: true, authToken: VALID_TOKEN }), {
    accessKeySet: () => { keySetCalled.resolve(); return keySetAnswer.promise; },
  });
  // An open browser that never answers the close, so close is still waiting on it below.
  const stalled = await openWebSocket(handle, [SIDECAR_AUTH_SUBPROTOCOL, `${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}${Buffer.from(VALID_TOKEN, "utf8").toString("base64url")}`]);
  stalled.pause();
  const encode = (part: object): string => Buffer.from(JSON.stringify(part)).toString("base64url");
  const upgrade = rawUpgrade(handle, { headers: [
    `Origin: ${ALLOWED_ORIGIN}`,
    `Sec-WebSocket-Protocol: ${SIDECAR_AUTH_SUBPROTOCOL}`,
    `Cf-Access-Jwt-Assertion: ${encode({ alg: "RS256", kid: "pending" })}.${encode({})}.c2lnbmF0dXJl`,
  ] });
  await withTestDeadline(keySetCalled.promise, "the upgrade waits on the Access key set");
  const closing = handle.close();
  keySetAnswer.reject(new Error("key set answered after close started"));
  try {
    assert.match(await upgrade, /^HTTP\/1\.1 503 Service Unavailable\r\n/u);
    await assert.rejects(fetch(`http://127.0.0.1:${String(handle.address.port)}${SIDECAR_HEALTHZ_PATH}`),
      "listening stops before close waits on open sockets");
  } finally {
    stalled.resume();
    await withTestDeadline(closing, "sidecar close");
  }
});

void test("healthz exposes only status, version, build, readiness, and uptime", async () => {
  const handle = await startTestSidecar(sidecarConfig());
  try {
    const origin = `http://127.0.0.1:${handle.address.port}`;
    const healthResult = await fetch(origin + SIDECAR_HEALTHZ_PATH);
    const healthBody = await healthResult.json() as Record<string, unknown>;
    assert.equal(healthResult.status, 200);
    assert.deepEqual(
      Object.keys(healthBody).sort(),
      ["accessVerification", "build", "ready", "status", "uptimeSeconds", "version"],
    );
    assert.equal(healthBody.accessVerification, "off");
    assert.equal(healthBody.build, "unknown");
    assert.equal(healthBody.ready, true);
    assert.equal(healthBody.status, "ok");
    assert.equal(healthBody.version, SIDECAR_VERSION);
    assert.equal(typeof healthBody.uptimeSeconds, "number");

    const missingResult = await fetch(origin + "/missing");
    assert.equal(missingResult.status, 404);
    await missingResult.body?.cancel();
  } finally {
    await closeTestSidecar(handle);
  }
});

void test("healthz is 503 until lanes are served, then 200 with the release build", async () => {
  const build = "0123456789abcdef0123456789abcdef01234567";
  let lanesServed = false;
  const handle = await startHandshakeTestSidecar(sidecarConfig(), { build, readReady: () => lanesServed });
  try {
    const url = `http://127.0.0.1:${handle.address.port}${SIDECAR_HEALTHZ_PATH}`;
    const starting = await fetch(url);
    assert.equal(starting.status, 503);
    assert.partialDeepStrictEqual(await starting.json(), { status: "unavailable", ready: false, build });
    lanesServed = true;
    const serving = await fetch(url);
    assert.equal(serving.status, 200);
    assert.partialDeepStrictEqual(await serving.json(), { status: "ok", ready: true, build });
  } finally {
    await closeTestSidecar(handle);
  }
});

void test("close tells an open browser socket 1012 and lets the close frame arrive behind queued output", async () => {
  const serverSocket = Promise.withResolvers<SidecarConnection["socket"]>();
  const handle = await startHandshakeTestSidecar(sidecarConfig(), { onConnection: (connection) => { serverSocket.resolve(connection.socket); } });
  const socket = await openWebSocket(handle, [SIDECAR_AUTH_SUBPROTOCOL]);
  await runClientHello(socket, {
    requestId: "close-hello", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [], timeoutMilliseconds: 2_000,
  });
  const closed = new Promise<number>((resolve) => { socket.once("close", (code: number) => resolve(code)); });
  // Larger than a loopback socket buffer, so the close frame queues behind it rather than flushing at once.
  (await withTestDeadline(serverSocket.promise, "the server side of the browser socket")).send(Buffer.alloc(4 * 1024 * 1024));
  await closeTestSidecar(handle);
  assert.equal(await withTestDeadline(closed, "the browser socket closes"), 1012);
});

void test("healthz fails when Access lacks an operator email", async () => {
  const config = sidecarConfig({ access: true });
  const fixtureEmail = ["operator", config.access!.teamDomain].join("@");
  for (const held of [true, false]) for (const operatorEmail of [fixtureEmail, undefined, ""]) {
    const access = { ...config.access!, ...(operatorEmail === undefined ? {} : { operatorEmail }) };
    let ready = true;
    const handle = await startHandshakeTestSidecar({ ...config, access }, { readUpdateHold: () => held ? {} : undefined, readReady: () => ready });
    try {
      const result = await fetch(`http://127.0.0.1:${handle.address.port}${SIDECAR_HEALTHZ_PATH}`);
      const body: unknown = await result.json();
      const configured = operatorEmail === fixtureEmail;
      assert.equal(result.status, configured ? 200 : 503);
      assert.partialDeepStrictEqual(body, configured ? { status: "ok", accessVerification: "on" }
        : { status: "error", accessVerification: "on", error: "Missing sidecar.access.operatorEmail" });
      ready = false;
      assert.equal((await fetch(result.url)).status, 503);
    } finally {
      await closeTestSidecar(handle);
    }
  }
});

void test("startup rejects empty origins and tokenless non-loopback binds", async () => {
  const validConfig = sidecarConfig();
  const emptyOriginsConfig = {
    ...validConfig,
    allowedOrigins: [],
  } as unknown as SidecarConfig;
  await assert.rejects(() => startTestSidecar(emptyOriginsConfig), ConfigResolutionError);
  await assert.rejects(
    () => startTestSidecar(sidecarConfig({ bindHost: "0.0.0.0" })),
    (error: unknown) => {
      assert.ok(error instanceof ConfigResolutionError);
      assert.match(error.message, /literal loopback/u);
      return true;
    },
  );
});
