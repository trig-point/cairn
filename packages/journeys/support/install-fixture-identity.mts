#!/usr/bin/env node
// A stand-in Access operator for the install run's browser stage (CAI-4493): a per-run key signs a fixture email,
// the swapped sidecar copy trusts that key through a fetch preload, and a loopback proxy adds the assertion on /ws.
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { SIDECAR_TOKEN_SUBPROTOCOL_PREFIX, type ServerMessage } from "@cairn/contract";

export const FIXTURE_EMAIL = "cairn-fixture-operator@example.test";
const KEY_ID = "cairn-install-fixture";

const OPERATOR_REFUSAL = "Operator sign-in required";
/** The journey prints it once the host refused a start without the operator; the stage requires it. */
export const RED_CONTROL_LINE = `INSTALLED_RED_CONTROL refused="${OPERATOR_REFUSAL}"`;

/** Passes only the host's refusal of a start without the operator. Worded without "passphrase", which the failure line's filter cuts. */
export function requireOperatorRefusal(reply: ServerMessage): void {
  if (reply.type === "error" && reply.code === "unauthorized" && reply.message === OPERATOR_REFUSAL) return;
  throw new Error(`A start without the operator was not refused: got ${reply.type} "${"message" in reply ? String(reply.message) : "no message"}"`);
}

export type FixtureIdentity = { email: string; assertion: string; certsUrl: string; jwks: string };

const base64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/** Claims match what Cloudflare Access issues for an email sign-in; the private key never leaves this function. */
export function fixtureIdentity(teamDomain: string, audience: string, lifetimeSeconds: number, now = Date.now()): FixtureIdentity {
  if (!/^[a-z0-9.-]+$/u.test(teamDomain) || audience.length === 0) throw new Error("Installed Access settings have no team domain or audience");
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const issuedAt = Math.floor(now / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", kid: KEY_ID, typ: "JWT" }));
  const payload = base64url(JSON.stringify({ type: "app", email: FIXTURE_EMAIL, iss: `https://${teamDomain}`, aud: [audience], iat: issuedAt, exp: issuedAt + lifetimeSeconds, sub: randomBytes(16).toString("hex") }));
  const signature = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(privateKey).toString("base64url");
  const jwks = JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: KEY_ID, alg: "RS256", use: "sig" }] });
  return { email: FIXTURE_EMAIL, assertion: `${header}.${payload}.${signature}`, certsUrl: `https://${teamDomain}/cdn-cgi/access/certs`, jwks };
}

/** Loaded into the swapped copy with --import; it has no imports, so it runs from any folder. */
export const PRELOAD_SOURCE = `const environment = process.env;
const certsUrl = environment.CAIRN_FIXTURE_CERTS_URL, jwks = environment.CAIRN_FIXTURE_JWKS;
if (!certsUrl || !jwks) throw new Error("fixture preload: CAIRN_FIXTURE_CERTS_URL and CAIRN_FIXTURE_JWKS are required");
const networkFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const address = String(input instanceof Request ? input["url"] : input);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (address !== certsUrl || method !== "GET") return networkFetch(input, init);
  process.stderr.write("fixture preload served the Access certs\\n");
  return Promise.resolve(new Response(jwks, { headers: { "content-type": "application/json" } }));
};
process.stderr.write("fixture preload installed\\n");
`;

export const preloadEnvironment = (identity: FixtureIdentity): NodeJS.ProcessEnv => ({ CAIRN_FIXTURE_CERTS_URL: identity.certsUrl, CAIRN_FIXTURE_JWKS: identity.jwks });

export type ProxyOptions = { upstreamPort: number; allowedOrigin: string; assertion: string };
export type FixtureProxy = { url: string; cookie: { name: string; value: string }; close: () => Promise<void> };

const COOKIE_NAME = "cairn_fixture_proxy";
const FORBIDDEN = "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/** Whether the cookie header holds this run's secret; names are trimmed the way the sidecar trims them. */
function hasSecret(header: string | undefined, secret: string): boolean {
  return (header ?? "").split(";").some(part => {
    const split = part.indexOf("=");
    return split !== -1 && part.slice(0, split).trim() === COOKIE_NAME && part.slice(split + 1).trim() === secret;
  });
}

/** The one passphrase subprotocol an upgrade offers, or undefined when it offers none or several. */
function passphraseProtocol(header: string | string[] | undefined): string | undefined {
  const offered = (Array.isArray(header) ? header.join(",") : header ?? "").split(",").map(value => value.trim()).filter(value => value.startsWith(SIDECAR_TOKEN_SUBPROTOCOL_PREFIX));
  return offered.length === 1 ? offered[0] : undefined;
}

/** Headers sent upstream: no client cookies or assertion, the sidecar's Host and allowed Origin, and the fixture assertion when asked. */
function upstreamHeaders(headers: IncomingHttpHeaders, options: ProxyOptions, withAssertion: boolean): IncomingHttpHeaders {
  const result: IncomingHttpHeaders = { ...headers, host: `127.0.0.1:${options.upstreamPort}` };
  delete result["cf-access-jwt-assertion"];
  delete result.cookie;
  if (headers.origin !== undefined || headers.upgrade !== undefined) result.origin = options.allowedOrigin;
  if (withAssertion) result["cf-access-jwt-assertion"] = options.assertion;
  return result;
}

const rawHead = (status: number, message: string, rawHeaders: string[]) => {
  const lines = [`HTTP/1.1 ${status} ${message}`];
  for (let index = 0; index < rawHeaders.length; index += 2) lines.push(`${rawHeaders[index]}: ${rawHeaders[index + 1]}`);
  return `${lines.join("\r\n")}\r\n\r\n`;
};

/**
 * A loopback-only proxy to the swapped copy. Every request must carry this run's cookie secret and this proxy's own Host,
 * and an upgrade its own Origin; no client cookie or assertion goes upstream. An upgrade gets the fixture assertion only
 * when it offers the same passphrase subprotocol as an earlier upgrade the sidecar accepted without any assertion, which
 * it does only for the configured passphrase while Access is on. A wrong or missing passphrase never gets the assertion.
 */
export async function startFixtureProxy(options: ProxyOptions): Promise<FixtureProxy> {
  const secret = randomBytes(32).toString("hex");
  const sockets = new Set<Socket | Duplex>(), proven = new Set<string>();
  let port = 0;
  const ownOrigin = () => `http://127.0.0.1:${port}`;
  const admitted = (request: IncomingMessage) => request.headers.host === `127.0.0.1:${port}` && hasSecret(request.headers.cookie, secret);
  const server = createServer((request, response) => {
    if (!admitted(request) || (request.headers.origin !== undefined && request.headers.origin !== ownOrigin())) { response.writeHead(403).end(); return; }
    const upstream = httpRequest({ host: "127.0.0.1", port: options.upstreamPort, method: request.method, path: request.url, headers: upstreamHeaders(request.headers, options, false) }, reply => {
      response.writeHead(reply.statusCode ?? 502, reply.rawHeaders);
      reply.pipe(response);
    });
    upstream.once("error", () => { if (!response.headersSent) response.writeHead(502); response.end(); });
    request.pipe(upstream);
  });
  server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  server.on("upgrade", (request: IncomingMessage, client: Duplex, head: Buffer) => {
    client.on("error", () => undefined);
    if (!admitted(request) || request.headers.origin !== ownOrigin() || URL.parse(request.url ?? "", ownOrigin())?.pathname !== "/ws") { client.end(FORBIDDEN); return; }
    const passphrase = passphraseProtocol(request.headers["sec-websocket-protocol"]);
    const withAssertion = passphrase !== undefined && proven.has(digest(passphrase));
    const upstream = httpRequest({ host: "127.0.0.1", port: options.upstreamPort, method: "GET", path: request.url, headers: upstreamHeaders(request.headers, options, withAssertion) });
    client.once("close", () => upstream.destroy());
    upstream.once("upgrade", (reply, socket, upstreamHead) => {
      if (client.destroyed) { socket.destroy(); return; }
      sockets.add(socket); socket.once("close", () => sockets.delete(socket));
      if (!withAssertion && passphrase !== undefined) proven.add(digest(passphrase));
      client.write(rawHead(101, "Switching Protocols", reply.rawHeaders));
      if (upstreamHead.length > 0) client.write(upstreamHead);
      if (head.length > 0) socket.write(head);
      socket.pipe(client).pipe(socket);
      socket.on("error", () => client.destroy()); client.on("close", () => socket.destroy());
    });
    upstream.once("response", reply => { client.write(rawHead(reply.statusCode ?? 502, reply.statusMessage ?? "", reply.rawHeaders)); reply.pipe(client); });
    upstream.once("error", () => client.destroy());
    upstream.end();
  });
  server.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Fixture proxy has no address");
  port = address.port;
  return {
    url: ownOrigin(), cookie: { name: COOKIE_NAME, value: secret },
    close: () => new Promise(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
}
