#!/usr/bin/env node
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { Socket } from "node:net";
import test from "node:test";
import type { ServerMessage } from "@cairn/contract";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { HANG_CEILING_MS } from "../support/processes.mts";
import { FIXTURE_EMAIL, PRELOAD_SOURCE, fixtureIdentity, preloadEnvironment, requireOperatorRefusal, startFixtureProxy } from "../support/install-fixture-identity.mts";

const TEAM = "cai4493-test.cloudflareaccess.com", AUDIENCE = "a".repeat(64), ALLOWED_ORIGIN = "http://127.0.0.1:8420";

void test("the fixture assertion verifies as an Access email sign-in against its own keys only, and the preload serves only its certs", async () => {
  const identity = fixtureIdentity(TEAM, AUDIENCE, 600), options = { algorithms: ["RS256"], issuer: `https://${TEAM}`, audience: AUDIENCE };
  const { payload } = await jwtVerify(identity.assertion, createLocalJWKSet(JSON.parse(identity.jwks) as JSONWebKeySet), options);
  assert.deepEqual([payload.email, payload.type, payload.common_name, payload.exp! - payload.iat!], [FIXTURE_EMAIL, "app", undefined, 600]);
  await assert.rejects(jwtVerify(identity.assertion, createLocalJWKSet(JSON.parse(fixtureIdentity(TEAM, AUDIENCE, 600).jwks) as JSONWebKeySet), options));
  assert.throws(() => fixtureIdentity("", AUDIENCE, 600), /no team domain or audience/u);
  const realFetch = globalThis.fetch, write = process.stderr.write.bind(process.stderr), preload = `data:text/javascript,${encodeURIComponent(PRELOAD_SOURCE)}#`;
  globalThis.fetch = () => Promise.resolve(new Response("network"));
  process.stderr.write = () => true;
  try {
    await assert.rejects(import(`${preload}missing`), /CAIRN_FIXTURE_CERTS_URL and CAIRN_FIXTURE_JWKS are required/u);
    Object.assign(process.env, preloadEnvironment(identity));
    await import(`${preload}loaded`);
    const bodies = await Promise.all([new Request(identity.certsUrl), new URL(identity.certsUrl), `${identity.certsUrl}?other`].map(async input => (await fetch(input)).text()));
    assert.deepEqual([...bodies, await (await fetch(identity.certsUrl, { method: "POST" })).text()], [identity.jwks, identity.jwks, "network", "network"]);
  } finally { globalThis.fetch = realFetch; process.stderr.write = write; for (const name of Object.keys(preloadEnvironment(identity))) Reflect.deleteProperty(process.env, name); }
});

/** Sends an upgrade straight to the proxy; a header given as undefined is left out. */
function upgrade(url: string, headers: Record<string, string | undefined>, path = "/ws"): Promise<number> {
  const sent = Object.fromEntries(Object.entries({ connection: "Upgrade", upgrade: "websocket", origin: url, ...headers }).filter((entry): entry is [string, string] => entry[1] !== undefined));
  return new Promise((resolve, reject) => {
    const outgoing = request({ host: "127.0.0.1", port: new URL(url).port, path, headers: sent });
    outgoing.once("upgrade", (_response, socket) => { socket.destroy(); resolve(101); });
    outgoing.once("response", response => { response.resume(); resolve(response.statusCode!); });
    outgoing.once("error", reject);
    outgoing.end();
  });
}

void test("the proxy refuses foreign requests, forwards no client credential, and adds the assertion only for the passphrase the sidecar accepted", { timeout: HANG_CEILING_MS }, async () => {
  const seen: IncomingHttpHeaders[] = [], sockets = new Set<Socket>(), accept = [true, true, true, false, true, true, true, true];
  const target = createServer((_request, response) => response.end("page"));
  target.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  target.on("upgrade", (incoming, socket: Socket) => { seen.push(incoming.headers); socket.end(accept.shift() ? "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n" : "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n"); });
  target.listen({ port: 0, host: "127.0.0.1" });
  await once(target, "listening");
  const proxyFor = () => startFixtureProxy({ upstreamPort: (target.address() as { port: number }).port, allowedOrigin: ALLOWED_ORIGIN, assertion: "fixture-assertion" });
  const proxy = await proxyFor(), second = await proxyFor(), secret = `${proxy.cookie.name}=${proxy.cookie.value}`;
  const RIGHT = "cairn-auth, cairn-token.cmlnaHQ", WRONG = "cairn-auth, cairn-token.d3Jvbmc";
  try {
    const refused = [upgrade(proxy.url, {}), upgrade(proxy.url, { cookie: `${proxy.cookie.name}=wrong` }), upgrade(proxy.url, { cookie: secret, origin: "http://127.0.0.1:1" }),
      upgrade(proxy.url, { cookie: secret, origin: undefined }), upgrade(proxy.url, { cookie: secret, host: "localhost" }), upgrade(proxy.url, { cookie: secret }, "/other"),
      upgrade(proxy.url, { cookie: secret }, "//[::1"), fetch(proxy.url).then(response => response.status)];
    assert.deepEqual([...await Promise.all(refused), seen.length], [403, 403, 403, 403, 403, 403, 403, 403, 0]);
    assert.equal(await (await fetch(proxy.url, { headers: { cookie: secret } })).text(), "page");
    // A padded Access cookie name is never forwarded, so its 101 cannot earn the assertion; then a refused and an accepted login.
    for (const cookie of [`CF_Authorization =client; ${secret}`, `CF_Authorization\t=client; ${secret}`, `CF_Authorization=client; ${secret}`]) {
      await upgrade(proxy.url, { cookie, "cf-access-jwt-assertion": "client-assertion" });
    }
    for (const protocol of [RIGHT, RIGHT, RIGHT, WRONG, undefined]) await upgrade(proxy.url, { cookie: secret, "sec-websocket-protocol": protocol });
    await upgrade(second.url, { cookie: `${second.cookie.name}=${second.cookie.value}`, "sec-websocket-protocol": RIGHT });
    assert.deepEqual(seen.map(headers => [headers["cf-access-jwt-assertion"], headers.cookie, headers.origin]), [
      ...Array.from({ length: 5 }, () => [undefined, undefined, ALLOWED_ORIGIN]), [ "fixture-assertion", undefined, ALLOWED_ORIGIN],
      ...Array.from({ length: 3 }, () => [undefined, undefined, ALLOWED_ORIGIN])]);
  } finally { await proxy.close(); await second.close(); for (const socket of sockets) socket.destroy(); target.close(); }
});

void test("a start without the operator passes only on the host's sign-in refusal; an offer, another error or any other answer fails with its own words", () => {
  const reply = (fields: Record<string, unknown>) => ({ requestId: "red-control", ...fields }) as unknown as ServerMessage;
  requireOperatorRefusal(reply({ type: "error", code: "unauthorized", message: "Operator sign-in required" }));
  for (const [answer, words] of [
    [{ type: "agent.spawn.placement", status: "offer" }, 'got agent.spawn.placement "no message"'],
    [{ type: "agent.spawn.placement", status: "reusable", message: "Start identity unavailable" }, 'got agent.spawn.placement "Start identity unavailable"'],
    [{ type: "agent.spawned" }, 'got agent.spawned "no message"'],
    [{ type: "error", code: "internal", message: "Operator sign-in required" }, 'got error "Operator sign-in required"'],
    [{ type: "error", code: "unauthorized", message: "Host has no operator email set" }, 'got error "Host has no operator email set"'],
  ] as const) assert.throws(() => requireOperatorRefusal(reply(answer)), { message: `A start without the operator was not refused: ${words}` });
});
