import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { ClientRequest, createServer, get, request, type IncomingMessage, type RequestListener } from "node:http";
import { connect, createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { GEMINI_BODY_LIMIT } from "../src/model-gateway/gemini-ingress.ts";
import { ModelGateway } from "../src/model-gateway/index.ts";
import { openLaneIngress } from "../src/model-gateway/lane-ingress.ts";
import { PAID_CODEX_BODY_LIMIT } from "../src/model-gateway/paid-codex-port.ts";
import { GatewayLaunchRoute } from "../src/model-gateway/launch-route.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { freePort, portOf } from "./support/relay-harness.mts";

const OPTIONS = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };
const CATALOG = "/v1beta/models";
const MODEL = CATALOG + "/gemini-4-neon";

async function listen(context: TestContext, handle: RequestListener, checkContinue?: RequestListener) {
  const server = createServer(handle);
  if (checkContinue !== undefined) server.on("checkContinue", checkContinue);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => { server.close(); server.closeAllConnections(); });
  return portOf(server);
}

async function gemini(context: TestContext, handle: RequestListener, readKey: () => string | undefined = () => "test-placeholder"): Promise<number> {
  const ingress = await openLaneIngress({ protocol: "gemini", upstreamPort: await listen(context, handle), readKey });
  context.after(ingress.close);
  return ingress.port;
}

async function raw(port: number, wire: string): Promise<string> {
  const socket = connect({ host: "127.0.0.1", port });
  socket.write(wire);
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of socket) chunks.push(chunk as Buffer);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ECONNRESET" || chunks.length === 0) throw error;
  }
  return Buffer.concat(chunks).toString();
}

function head(method: string, path: string, headers = ""): string {
  return `${method} ${path} HTTP/1.1\r\nHost: lane\r\n${headers}\r\n`;
}

const MIB = 1024 * 1024;

function chunk(size: number): Buffer {
  return Buffer.concat([Buffer.from(`${size.toString(16)}\r\n`), Buffer.alloc(size), Buffer.from("\r\n")]);
}

/** A whole chunked upload in 16-byte chunks, whose framing adds over a third to what the socket reads. */
function smallChunks(size: number): Buffer {
  const one = Buffer.from(`10\r\n${"x".repeat(16)}\r\n`);
  return Buffer.concat([Buffer.alloc(size / 16 * one.length, one), Buffer.from("0\r\n\r\n")]);
}

/** The body of a chunked reply, read from the whole exchange. */
function replyBodyOf(reply: string): string {
  const status = reply.lastIndexOf("HTTP/1.1 ");
  let rest = reply.slice(reply.indexOf("\r\n\r\n", status) + 4);
  let body = "";
  for (let size = Number.parseInt(rest, 16); size > 0; size = Number.parseInt(rest, 16)) {
    const from = rest.indexOf("\r\n") + 2;
    body += rest.slice(from, from + size);
    rest = rest.slice(from + size + 2);
  }
  return body;
}

/** A bare socket that reads the whole reply and then goes on uploading, so only the ingress can stop early. */
async function uploadPastReply(context: TestContext, port: number, wire: string, before: Buffer, after: () => Promise<Buffer> | Buffer,
  onStatus: () => void = () => undefined, onBodyRead: () => void = () => undefined): Promise<{ reply: string; readToEnd: boolean; bytesRead: number; sentAll: boolean; laneError: string | undefined }> {
  const { promise: closed, resolve: recordClose } = Promise.withResolvers<{ readToEnd: boolean; bytesRead: number; sentAll: boolean }>();
  const started = channel("http.server.request.start");
  const observe = (message: unknown): void => {
    const { request: incoming } = message as { request: IncomingMessage };
    const { socket } = incoming;
    if (socket.localPort !== port) return;
    incoming.once("end", onBodyRead);
    socket.once("close", () => recordClose({ readToEnd: incoming.complete, bytesRead: socket.bytesRead, sentAll: socket.writableFinished }));
  };
  started.subscribe(observe);
  context.after(() => { started.unsubscribe(observe); });
  const lane = connect({ host: "127.0.0.1", port });
  context.after(() => { lane.destroy(); });
  let laneError: string | undefined;
  lane.on("error", error => { laneError = (error as NodeJS.ErrnoException).code; });
  const { promise: replied, resolve: sawReply, reject: noReply } = Promise.withResolvers<void>();
  let reply = "";
  const laneClosed = once(lane, "close").catch(() => undefined);
  lane.once("close", () => { noReply(new Error(`lane closed before a whole chunked reply, got: ${reply}`)); });
  lane.on("data", (data: Buffer) => {
    reply += data.toString();
    if (reply.includes("\r\n\r\n")) onStatus();
    if (reply.endsWith("0\r\n\r\n")) sawReply();
  });
  lane.write(wire);
  lane.write(before);
  await replied;
  lane.write(await after());
  const seen = await closed;
  await laneClosed;
  started.unsubscribe(observe);
  return { reply, ...seen, laneError };
}

void test("Gemini admits exactly the native methods and approved model IDs", OPTIONS, async context => {
  const acceptedModels = [
    "gemini-4-neon", "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh",
    "gemini-3.1-flash-lite-preview", "gemini-4-hydrogen", "gemini-3.8-flash",
    "gemini-helium", "gemini-helium-minimal", "gemini-helium-low", "gemini-helium-medium",
    "gemini-helium-high", "gemini-helium-xhigh", "gemini-3.1-flash-lite",
  ];
  const operations = ["generateContent", "streamGenerateContent", "countTokens"];
  const approved = ["GET " + CATALOG, ...acceptedModels.flatMap(model => [
    `GET ${CATALOG}/${model}`, ...operations.map(operation => `POST ${CATALOG}/${model}:${operation}`),
  ])];
  const forwarded: string[] = [];
  const port = await gemini(context, (incoming, response) => {
    forwarded.push(`${incoming.method} ${incoming.url}`);
    response.end("ok");
  });
  for (const line of approved) {
    const [method, path] = line.split(" ") as [string, string];
    assert.match(await raw(port, head(method, path)), /^HTTP\/1\.1 200/u);
  }
  for (const [method, path] of [
    ["POST", CATALOG], ["POST", MODEL], ["HEAD", MODEL], ["GET", MODEL + ":generateContent"],
    ["GET", CATALOG + "/gemini-unknown"], ["GET", CATALOG + "/gemini-helium-max"], ["POST", MODEL + ":other"], ["GET", MODEL + "/"],
    ["GET", CATALOG + "/../models/gemini-4-neon"], ["GET", CATALOG + "/%67emini-4-neon"],
    ["GET", CATALOG + "/./gemini-4-neon"], ["GET", CATALOG + "\\gemini-4-neon"],
    ["GET", "http://lane" + CATALOG], ["GET", CATALOG + "#fragment"], ["POST", "/v1/chat/completions"],
  ] as const) {
    assert.match(await raw(port, head(method, path)), /^HTTP\/1\.1 [45]/u, `${method} ${path}`);
  }
  assert.deepEqual(forwarded, approved);
});

void test("Gemini rejects malformed framing, CONNECT, upgrades and oversized declared bodies before forwarding", OPTIONS, async context => {
  let count = 0;
  const port = await gemini(context, (_incoming, response) => { count += 1; response.end(); });
  const post = (headers: string) => head("POST", MODEL + ":generateContent", headers);
  for (const [wire, status] of [
    [head("CONNECT", "lane:443"), 405],
    [head("GET", MODEL, "Connection: Upgrade\r\nUpgrade: websocket\r\n"), 400],
    [head("GET", MODEL, "Upgrade: websocket\r\n"), 400],
    [head("GET", MODEL).replace("\r\n", "\n"), 400],
    [head("GET", MODEL).replace("\r\n", "\r"), 400],
    [post("Content-Length: 0\r\nContent-Length: 0\r\n"), 400],
    [post("Content-Length: 0\r\nTransfer-Encoding: chunked\r\n"), 400],
    [post("Transfer-Encoding: gzip, chunked\r\n") + "0\r\n\r\n", 400],
    [post(`Expect: 100-continue\r\nContent-Length: ${GEMINI_BODY_LIMIT + 1}\r\n`), 413],
  ] as const) assert.match(await raw(port, wire), new RegExp(`^HTTP/1\\.1 ${status} `, "u"));
  assert.equal(count, 0);
});

void test("Gemini replaces every credential form, uses the current key and refuses a missing key", OPTIONS, async context => {
  let key: string | undefined = randomBytes(32).toString("hex");
  const forwarded: boolean[] = [];
  const port = await gemini(context, (incoming, response) => {
    forwarded.push(incoming.url === MODEL + "?alt=sse"
      && incoming.headers["x-goog-api-key"] === key
      && incoming.rawHeaders.filter(header => header.toLowerCase() === "x-goog-api-key").length === 1
      && incoming.headers.authorization === undefined
      && incoming.headers["x-api-key"] === undefined
      && incoming.headers["proxy-authorization"] === undefined
      && incoming.headers.accept === undefined);
    response.end("safe response");
  }, () => key);
  const wire = head("GET", MODEL + "?key=placeholder&auth_token=placeholder&alt=sse&other=gone",
    "Authorization: Bearer caller\r\nX-Goog-Api-Key: caller\r\nx-goog-api-key: second\r\nX-Api-Key: caller\r\nProxy-Authorization: caller\r\nConnection: accept\r\nAccept: application/json\r\n");
  assert.match(await raw(port, wire), /^HTTP\/1\.1 200/u);
  key = randomBytes(32).toString("hex");
  const response = await raw(port, wire);
  assert.match(response, /^HTTP\/1\.1 200/u);
  assert.equal(response.includes(key), false);
  const previous = key;
  key = undefined;
  const refused = await raw(port, wire);
  assert.match(refused, /^HTTP\/1\.1 503[\s\S]+Gemini client key unavailable/u);
  assert.equal(refused.includes(previous), false);
  assert.deepEqual(forwarded, [true, true]);
});

void test("Gemini streams the continued request and the last SSE byte", OPTIONS, async context => {
  let body = "";
  const expected = "data: first\n\ndata: last\n\n";
  const port = await gemini(context, (incoming, response) => {
    incoming.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    incoming.once("end", () => {
      response.setHeader("content-type", "text/event-stream");
      response.write(expected.slice(0, 14));
      response.end(expected.slice(14));
    });
  });
  const outgoing = request({ host: "127.0.0.1", port, method: "POST", path: MODEL + ":streamGenerateContent?alt=sse",
    headers: { expect: "100-continue", "transfer-encoding": "chunked" } });
  const result = once(outgoing, "response");
  outgoing.flushHeaders();
  await once(outgoing, "continue");
  outgoing.write("part");
  outgoing.end("-two");
  const [response] = await result as [IncomingMessage];
  const bytes = Buffer.concat(await Array.fromAsync(response as AsyncIterable<Buffer>));
  assert.equal(body, "part-two");
  assert.equal(bytes.toString(), expected);
});

void test("Gemini returns 413 for a chunked body that grows past the limit", OPTIONS, async context => {
  const port = await gemini(context, (incoming, response) => {
    incoming.resume();
    incoming.on("error", () => undefined);
    incoming.once("end", () => response.end("accepted"));
  });
  const outgoing = request({ host: "127.0.0.1", port, method: "POST", path: MODEL + ":generateContent" });
  const result = once(outgoing, "response");
  outgoing.write(Buffer.alloc(GEMINI_BODY_LIMIT));
  outgoing.end("extra");
  const [response] = await result as [IncomingMessage];
  assert.equal(response.statusCode, 413);
  response.resume();
});

void test("Gemini delivers an upstream 401 before a large upload finishes", OPTIONS, async context => {
  let sawContinue = false;
  let upstreamRead = 0;
  const reject: RequestListener = (incoming, response) => {
    sawContinue = incoming.headers.expect === "100-continue";
    incoming.on("data", (chunk: Buffer) => { upstreamRead += chunk.length; });
    response.writeHead(401, { connection: "close" });
    response.end("revoked key");
  };
  const upstreamPort = await listen(context, reject, reject);
  const ingress = await openLaneIngress({ protocol: "gemini", upstreamPort, readKey: () => "test-placeholder" });
  context.after(ingress.close);
  const outgoing = request({ host: "127.0.0.1", port: ingress.port, method: "POST", path: MODEL + ":generateContent",
    headers: { "content-length": 1024 * 1024 }, signal: context.signal });
  context.after(() => { outgoing.destroy(); });
  const result = once(outgoing, "response");
  outgoing.write(Buffer.alloc(512 * 1024));
  const [response] = await result as [IncomingMessage];
  assert.equal(response.statusCode, 401);
  const bytes = Buffer.concat(await Array.fromAsync(response as AsyncIterable<Buffer>));
  assert.equal(bytes.toString(), "revoked key");
  assert.equal(sawContinue, true);
  assert.equal(upstreamRead, 0);
});

async function expectRefusal(context: TestContext, upstreamPort: number) {
  const ingress = await openLaneIngress({ protocol: "gemini", upstreamPort, readKey: () => "test-placeholder" });
  context.after(ingress.close);
  const outgoing = request({ host: "127.0.0.1", port: ingress.port, method: "POST", path: MODEL + ":generateContent",
    headers: { expect: "100-continue", "content-length": 1024 * 1024 }, signal: context.signal });
  context.after(() => { outgoing.destroy(); });
  let continued = false;
  outgoing.once("continue", () => {
    continued = true;
    outgoing.end(Buffer.alloc(1024 * 1024));
  });
  const result = once(outgoing, "response");
  outgoing.flushHeaders();
  const [response] = await result as [IncomingMessage];
  const body = Buffer.concat(await Array.fromAsync(response as AsyncIterable<Buffer>)).toString();
  const unasked = await uploadPastReply(context, ingress.port,
    head("POST", MODEL + ":generateContent", `Expect: 100-continue\r\nContent-Length: ${MIB}\r\n`), Buffer.alloc(0), () => Buffer.alloc(MIB));
  return { status: response.statusCode, body, continued, waitedForBody: unasked.readToEnd };
}

void test("Gemini returns an early 401 without telling the client to upload", OPTIONS, async context => {
  const reject: RequestListener = (_incoming, response) => {
    response.writeHead(401, { connection: "close" });
    response.end("revoked key");
  };
  const upstreamPort = await listen(context, reject, reject);
  assert.deepEqual(await expectRefusal(context, upstreamPort), { status: 401, body: "revoked key", continued: false, waitedForBody: false });
});

void test("Gemini returns 502 without telling the client to upload when upstream is unreachable", OPTIONS, async context => {
  assert.deepEqual(await expectRefusal(context, await freePort()), { status: 502, body: "Gemini upstream unavailable", continued: false, waitedForBody: false });
});

async function expectEarly429(context: TestContext, replyBody: string): Promise<void> {
  const { promise: receivedStatus, resolve: finishReply } = Promise.withResolvers<void>();
  const { promise: upstreamClosed, resolve: markUpstreamClosed } = Promise.withResolvers<void>();
  const upstreamPort = await listen(context, (incoming, response) => {
    incoming.once("data", () => {
      response.writeHead(429, { connection: "close", "retry-after": "10", "transfer-encoding": "chunked" });
      if (replyBody.length === 0) response.end();
      else {
        response.write(replyBody);
        void receivedStatus.then(() => { response.end(); });
      }
    });
  });
  const created = channel("http.client.request.created");
  let emittedWriteError = false;
  const injectWriteError = (message: unknown): void => {
    if (typeof message !== "object" || message === null || !("request" in message)) return;
    const upstream = message.request;
    if (!(upstream instanceof ClientRequest) || upstream.getHeader("host") !== `127.0.0.1:${upstreamPort}`) return;
    upstream.once("close", markUpstreamClosed);
    upstream.prependOnceListener("response", () => {
      emittedWriteError = true;
      upstream.emit("error", Object.assign(new Error("Upload write failed"), { code: "EPIPE" }));
    });
  };
  created.subscribe(injectWriteError);
  context.after(() => { created.unsubscribe(injectWriteError); });
  const ingress = await openLaneIngress({ protocol: "gemini", upstreamPort, readKey: () => "test-placeholder" });
  context.after(ingress.close);
  const prefix = Buffer.from("first byte reaches upstream");
  // The empty reply's lane also asks first: once told to continue it is uploading, and is waited for.
  const ask = replyBody.length === 0 ? "Expect: 100-continue\r\n" : "";
  const seen = await uploadPastReply(context, ingress.port, head("POST", MODEL + ":generateContent", `${ask}Content-Length: ${MIB}\r\n`),
    prefix, async () => { await upstreamClosed; return Buffer.alloc(MIB - prefix.length); }, finishReply);
  assert.match(seen.reply, /HTTP\/1\.1 429[\s\S]*\r\nretry-after: 10\r\n/u);
  assert.equal(replyBodyOf(seen.reply), replyBody);
  assert.equal(emittedWriteError, true);
  assert.deepEqual([seen.readToEnd, seen.laneError], [true, undefined]);
}

void test("Gemini delivers an early 429 after the upstream has started reading", OPTIONS, async context => {
  await expectEarly429(context, "rate limited");
});

void test("Gemini delivers an empty early 429 before the lane finishes uploading", OPTIONS, async context => {
  await expectEarly429(context, "");
});

void test("Gemini aborts the upstream response when the lane disconnects", OPTIONS, async context => {
  const { promise: closed, resolve: upstreamClosed } = Promise.withResolvers<boolean>();
  const port = await gemini(context, (_incoming, response) => {
    response.write("data: opened\n\n");
    response.once("close", () => upstreamClosed(response.writableFinished));
  });
  const outgoing = get({ host: "127.0.0.1", port, path: CATALOG });
  const [response] = await once(outgoing, "response") as [IncomingMessage];
  await once(response, "data");
  outgoing.destroy();
  assert.equal(await closed, false);
});

void test("Gemini never returns a credential echoed across response chunks", OPTIONS, async context => {
  const key = randomBytes(32).toString("hex");
  const port = await gemini(context, (_incoming, response) => {
    response.write("safe " + key.slice(0, 12));
    response.end(key.slice(12) + " secret");
  }, () => key);
  const [response] = await once(get({ host: "127.0.0.1", port, path: CATALOG }), "response") as [IncomingMessage];
  let received = "";
  await assert.rejects(async () => { for await (const chunk of response) received += String(chunk); }, { code: "ECONNRESET" });
  assert.equal(received.includes(key), false);
});

void test("Gemini refuses Node transport debugging before reading the credential", OPTIONS, async context => {
  let keyReads = 0;
  const port = await gemini(context, (_incoming, response) => response.end("unexpected"), () => {
    keyReads += 1;
    return "test-placeholder";
  });
  const previous = process.env["NODE_DEBUG"];
  process.env["NODE_DEBUG"] = "hTtP*";
  try {
    assert.match(await raw(port, head("GET", CATALOG)), /^HTTP\/1\.1 503[\s\S]+Disable NODE_DEBUG for Gemini/u);
    assert.equal(keyReads, 0);
  } finally {
    if (previous === undefined) delete process.env["NODE_DEBUG"];
    else process.env["NODE_DEBUG"] = previous;
  }
});

void test("Gemini reports the missing route or key before the unavailable ingress", OPTIONS, context => {
  const stateRoot = mkdtempSync(join(tmpdir(), "cairn-gemini-key-"));
  context.after(() => rmSync(stateRoot, { recursive: true, force: true }));
  const clientKeyPath = join(stateRoot, "client-key");
  const routeDirectory = join(stateRoot, "routes");
  const withoutBalancer = new GatewayLaunchRoute({ ports: {}, clientKeyPath, routeDirectory });
  const withoutIngress = new GatewayLaunchRoute({ ports: { gemini: 1 }, clientKeyPath, routeDirectory });
  assert.deepEqual(withoutBalancer.report("gemini"), { route: "unusable", reason: "missing-route-key" });
  assert.deepEqual(withoutIngress.report("gemini"), { route: "unusable", reason: "gateway-key-missing" });
  writeFileSync(clientKeyPath, "", { mode: 0o600 });
  assert.deepEqual(withoutIngress.report("gemini"), { route: "unusable", reason: "gateway-key-unsafe" });
  if (process.platform !== "win32") {
    writeFileSync(clientKeyPath, "test-placeholder");
    assert.deepEqual(withoutIngress.report("gemini"), { route: "unusable", reason: "route-target-unreadable" });
  }
});

void test("member startup reopens the Gemini ingress and persists a new port when the old port is held", OPTIONS, async context => {
  const stateRoot = mkdtempSync(join(tmpdir(), "cairn-gemini-ingress-"));
  context.after(() => rmSync(stateRoot, { recursive: true, force: true }));
  const clientKeyPath = join(stateRoot, "client-key");
  writeFileSync(clientKeyPath, "test-placeholder\n", { mode: 0o600 });
  const makeMember = () => new ModelGateway({
    stateRoot, nodeId: "test", secret: "test", config: { mode: "client", relayUrl: "ws://127.0.0.1:1",
      clientKeyPath, gemini: { port: 0 }, codex: { port: 0 } },
    onDiagnostic: message => diagnostics.push(message),
  });
  const diagnostics: string[] = [];
  const first = makeMember();
  context.after(() => first.stop());
  await (await first.start()).geminiReady;
  const baseUrl = first.route.geminiBaseUrl;
  assert.ok(baseUrl);
  assert.ok(Number(readFileSync(join(stateRoot, "paid-codex-ingress-port"), "utf8")) > 0, "the start opens the paid Codex port");
  await first.stop();
  const second = makeMember();
  context.after(() => second.stop());
  await (await second.start()).geminiReady;
  assert.equal(second.route.geminiBaseUrl, baseUrl);
  await second.stop();
  const held = createServer().listen(Number(new URL(baseUrl).port), "127.0.0.1");
  await once(held, "listening");
  context.after(() => { held.close(); });
  const recovered = makeMember();
  context.after(() => recovered.stop());
  await (await recovered.start()).geminiReady;
  assert.ok(recovered.route.geminiBaseUrl);
  assert.notEqual(recovered.route.geminiBaseUrl, baseUrl);
  assert.equal(readFileSync(join(stateRoot, "gemini-ingress-port"), "utf8").trim(), new URL(recovered.route.geminiBaseUrl).port);
  assert.ok((await recovered.route.openCodexIngress()).port > 0);
  assert.deepEqual(diagnostics, ["Gemini ingress could not reopen its saved port (EADDRINUSE)"]);
});

void test("Gemini ingress can start again after the port file write fails", OPTIONS, async context => {
  const cwd = mkdtempSync(join(tmpdir(), "cairn-gemini-ingress-retry-"));
  const geminiIngressPortPath = join(cwd, "port");
  mkdirSync(geminiIngressPortPath);
  const diagnostics: string[] = [];
  const route = new GatewayLaunchRoute({ geminiIngressPortPath, routeDirectory: cwd, ports: { gemini: 1 },
    clientKeyPath: join(cwd, "key"), onDiagnostic: message => diagnostics.push(message) });
  context.after(() => { route.stop(); rmSync(cwd, { recursive: true, force: true }); });
  await Promise.all([route.startGeminiIngress(), route.startGeminiIngress()]);
  assert.equal(route.geminiBaseUrl, undefined);
  assert.deepEqual(diagnostics, ["Gemini ingress port unavailable"]);
  rmSync(geminiIngressPortPath, { recursive: true });
  await route.startGeminiIngress();
  assert.ok(route.geminiBaseUrl);
  assert.equal(readFileSync(geminiIngressPortPath, "utf8").trim(), new URL(route.geminiBaseUrl).port);
});

void test("a Gemini member reports a client port bind failure without opening ingress", OPTIONS, async context => {
  const cwd = mkdtempSync(join(tmpdir(), "cairn-gemini-client-port-"));
  const claimedPort = await listen(context, (_request, response) => { response.end(); });
  const diagnostics: string[] = [];
  const gateway = new ModelGateway({ stateRoot: cwd, nodeId: "test", secret: "fixture",
    config: { mode: "client", relayUrl: "ws://127.0.0.1:1", clientKeyPath: join(cwd, "key"), gemini: { port: claimedPort } },
    onDiagnostic: message => diagnostics.push(message) });
  context.after(async () => { await gateway.stop(); rmSync(cwd, { recursive: true, force: true }); });
  await (await gateway.start()).geminiReady;
  assert.deepEqual(diagnostics, ["Gemini relay client port unavailable"]);
  assert.equal(gateway.route.geminiBaseUrl, undefined);
  // The program on that port would be sent this machine's key.
  assert.equal(existsSync(join(cwd, "paid-codex-ingress-port")), false);
  await assert.rejects(gateway.route.openPaidCodexIngress(), /Gemini port is not bound/u);
});

void test("Gemini closes on an early 401 or a missing-key refusal only after the lane's upload", OPTIONS, async context => {
  const reject: RequestListener = (_incoming, response) => {
    response.writeHead(401, { connection: "close" });
    response.end("revoked key");
  };
  const upstreamPort = await listen(context, reject, reject);
  const rows: Array<[string, boolean, string | undefined]> = [];
  for (const readKey of [() => "test-placeholder", () => undefined]) {
    const ingress = await openLaneIngress({ protocol: "gemini", upstreamPort, readKey });
    context.after(ingress.close);
    const seen = await uploadPastReply(context, ingress.port, head("POST", MODEL + ":generateContent", `Content-Length: ${MIB}\r\n`),
      Buffer.alloc(MIB / 2), () => Buffer.alloc(MIB / 2));
    rows.push([seen.reply.slice(9, 12), seen.readToEnd, seen.laneError]);
  }
  assert.deepEqual(rows, [["401", true, undefined], ["503", true, undefined]]);
  // A valid upload is waited for however much framing it carries after the reply has ended.
  const ingress = await openLaneIngress({ protocol: "gemini", upstreamPort, readKey: () => "test-placeholder" });
  context.after(ingress.close);
  const framed = await uploadPastReply(context, ingress.port, head("POST", MODEL + ":generateContent", "Transfer-Encoding: chunked\r\n"),
    Buffer.alloc(0), () => smallChunks(15 * MIB));
  assert.deepEqual([framed.reply.slice(9, 12), framed.readToEnd, framed.laneError], ["401", true, undefined]);
  const keyless = await openLaneIngress({ protocol: "gemini", upstreamPort, readKey: () => undefined });
  context.after(keyless.close);
  const unasked = await uploadPastReply(context, keyless.port,
    head("POST", MODEL + ":generateContent", `Expect: 100-continue\r\nContent-Length: ${MIB}\r\n`), Buffer.alloc(0), () => Buffer.alloc(MIB));
  assert.deepEqual([unasked.reply.slice(9, 12), unasked.readToEnd], ["503", false]);
});

void test("Gemini stops waiting for a refused upload at the body limit", OPTIONS, async context => {
  // Node warns when listeners pile up, as they would if every chunk past the limit closed the socket again.
  const warnings: string[] = [];
  const observeWarning = (warning: Error): void => { warnings.push(warning.name); };
  process.on("warning", observeWarning);
  context.after(() => { process.off("warning", observeWarning); });
  const atOnce: RequestListener = (_incoming, response) => {
    response.writeHead(401, { connection: "close" });
    response.end("revoked key");
  };
  // This upstream refuses only once it has read 10 MiB, so the lane's earlier bytes count against the limit.
  // It is a bare socket that goes on reading, so the refusal is not lost to its own close.
  const sockets = new Set<Socket>();
  const midUpload = createTcpServer(socket => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    let read = 0;
    let refused = false;
    socket.once("data", () => { socket.write("HTTP/1.1 100 Continue\r\n\r\n"); });
    socket.on("data", (data: Buffer) => {
      read += data.length;
      if (refused || read < 10 * MIB) return;
      refused = true;
      socket.write("HTTP/1.1 401 Unauthorized\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nb\r\nrevoked key\r\n0\r\n\r\n");
    });
  });
  midUpload.listen(0, "127.0.0.1");
  await once(midUpload, "listening");
  context.after(() => { midUpload.close(); for (const socket of sockets) socket.destroy(); });
  const chunked = head("POST", MODEL + ":generateContent", "Transfer-Encoding: chunked\r\n");
  const past = (size: number) => () => Buffer.concat([chunk(size), Buffer.from("0\r\n\r\n")]);
  const rows: Array<[string, string, boolean, boolean]> = [];
  for (const [label, upstream, readKey, before, after] of [
    ["missing key", atOnce, () => undefined, chunk(1024), past(24 * MIB)],
    ["upstream 401", atOnce, () => "test-placeholder", chunk(1024), past(24 * MIB)],
    ["upstream 401 after 10 MiB", "mid-upload", () => "test-placeholder", chunk(11 * MIB), past(8 * MIB)],
  ] as const) {
    const upstreamPort = upstream === atOnce ? await listen(context, atOnce, atOnce) : portOf(midUpload);
    const ingress = await openLaneIngress({ protocol: "gemini", upstreamPort, readKey });
    context.after(ingress.close);
    const seen = await uploadPastReply(context, ingress.port, chunked, before, after);
    rows.push([label, seen.reply.slice(9, 12), seen.readToEnd, seen.sentAll]);
  }
  assert.deepEqual(rows, [["missing key", "503", false, true], ["upstream 401", "401", false, true], ["upstream 401 after 10 MiB", "401", false, true]]);
  // The ingress's own 413 cuts the upload off at once, though the lane has yet to end it.
  const silent = await openLaneIngress({ protocol: "gemini", upstreamPort: await listen(context, incoming => { incoming.resume(); }), readKey: () => "test-placeholder" });
  context.after(silent.close);
  const lane = connect({ host: "127.0.0.1", port: silent.port });
  context.after(() => { lane.destroy(); });
  lane.on("error", () => undefined).resume();
  lane.write(chunked);
  lane.write(chunk(GEMINI_BODY_LIMIT + 1));
  await new Promise<void>(resolve => { lane.once("close", () => resolve()); });
  // A declared length over the limit is not waited for at all, whatever it was refused for.
  const ingress = await openLaneIngress({ protocol: "gemini", upstreamPort: await listen(context, atOnce), readKey: () => "test-placeholder" });
  context.after(ingress.close);
  const declared = await uploadPastReply(context, ingress.port, head("POST", "/v1/unknown", `Content-Length: ${64 * MIB}\r\n`),
    Buffer.alloc(1024), () => Buffer.alloc(24 * MIB));
  assert.deepEqual([declared.reply.slice(9, 12), declared.bytesRead < 8 * MIB], ["403", true]);
  assert.deepEqual(warnings, []);
});

void test("Gemini delivers the whole slow reply to a valid upload just under the body limit", OPTIONS, async context => {
  const path = MODEL + ":generateContent";
  const rows: Array<[string, string, string, string | undefined]> = [];
  for (const [label, status, framing, upload] of [
    ["declared, 16 MiB less 64", "429", `Content-Length: ${GEMINI_BODY_LIMIT - 64}`, Buffer.alloc(GEMINI_BODY_LIMIT - 64)],
    ["15 MiB in 16-byte chunks", "200", "Transfer-Encoding: chunked", smallChunks(15 * MIB)],
  ] as const) {
    const { promise: bodyRead, resolve: sawBody } = Promise.withResolvers<void>();
    // The upstream answers early and finishes only once the ingress has the whole upload.
    const upstreamPort = await listen(context, (incoming, response) => {
      incoming.once("data", () => {
        response.writeHead(Number(status), { "transfer-encoding": "chunked" });
        response.write("first, ");
        void bodyRead.then(() => { response.end("then the rest"); });
      });
      incoming.on("error", () => undefined);
    });
    const ingress = await openLaneIngress({ protocol: "gemini", upstreamPort, readKey: () => "test-placeholder" });
    context.after(ingress.close);
    const seen = await uploadPastReply(context, ingress.port, head("POST", path, `${framing}\r\n`), upload, () => Buffer.alloc(0), undefined, sawBody);
    rows.push([label, seen.reply.slice(9, 12), replyBodyOf(seen.reply), seen.laneError]);
  }
  assert.deepEqual(rows, [
    ["declared, 16 MiB less 64", "429", "first, then the rest", undefined],
    ["15 MiB in 16-byte chunks", "200", "first, then the rest", undefined],
  ]);
});

void test("both ends pass exactly Muse's calls, the port only with a muse- model and its own key", OPTIONS, async context => {
  const seen: string[] = [];
  const upstream: RequestListener = (incoming, response) => {
    let body = "";
    incoming.on("data", (data: Buffer) => { body += data.toString(); });
    incoming.once("end", () => {
      const keys = ["authorization", "x-api-key", "x-goog-api-key"].map(name => String(incoming.headers[name] ?? "-"));
      seen.push(`${incoming.method} ${incoming.url} ${keys.join(" ")} ${body}`);
      response.end("ok");
    });
  };
  const port = await gemini(context, upstream);
  const relay = await openLaneIngress({ protocol: "gemini-relay", upstreamPort: await listen(context, upstream), readKey: () => undefined });
  context.after(relay.close);
  const call = (at: number, method: string, path: string, body: string, origin = "") => raw(at, head(method, path,
    `Authorization: Bearer own\r\nX-Api-Key: own\r\nX-Goog-Api-Key: own\r\n${origin}${body === "" ? "" : `Content-Length: ${Buffer.byteLength(body)}\r\n`}`) + body);
  const muse = '{"model":"muse-spark"}';
  // method, path, body; whether the port passes it, whether the gateway's end does
  for (const [method, path, body, atPort, atRelay] of [
    ["GET", "/muse-code/models", "", true, true],
    ["POST", "/v1/responses", muse, true, true],
    ["POST", "/muse-code/search", '{"query":"q"}', true, true],
    ["POST", "/v1/responses", '{"model":"gpt-5.5"}', false, true],
    ["POST", "/v1/responses", '{"model":"paid-work/muse-spark"}', false, true],
    ["POST", "/v1/responses", "{}", false, true],
    ["POST", "/v1/responses", "not json", false, true],
    ["POST", "/muse-code/models", "", false, false],
    ["GET", "/muse-code/search", "", false, false],
    ["GET", "/muse-code/config", "", false, false],
    ["POST", "/muse-code/browser_open", "{}", false, false],
    ["GET", "/muse-code/models/", "", false, false],
    ["GET", "/v0/management/config", "", false, false],
  ] as const) {
    const row = `${method} ${path} ${body}`;
    seen.length = 0;
    assert.match(await call(port, method, path, body), atPort ? /^HTTP\/1\.1 200 /u : /^HTTP\/1\.1 403 /u, `port: ${row}`);
    assert.deepEqual(seen, atPort ? [`${method} ${path} - - test-placeholder ${body}`] : [], `port: ${row}`);
    seen.length = 0;
    assert.match(await call(relay.port, method, path, body), atRelay ? /^HTTP\/1\.1 200 /u : /^HTTP\/1\.1 403 /u, `relay: ${row}`);
    assert.deepEqual(seen, atRelay ? [`${method} ${path} Bearer own own own ${body}`] : [], `relay: ${row}`);
  }
  seen.length = 0;
  // The balancer must not be able to read a second model name from the body.
  assert.match(await call(port, "POST", "/v1/responses", '{"model":"gpt-5.5","model":"muse-spark"}'), /^HTTP\/1\.1 200 /u);
  assert.deepEqual(seen, [`POST /v1/responses - - test-placeholder ${muse}`]);
  assert.match(await call(port, "GET", "/muse-code/config", ""), /Muse request refused\r\n/u);
  assert.match(await call(port, "POST", "/v1/responses", muse, "Origin: null\r\n"), /^HTTP\/1\.1 403 [\s\S]*Muse request refused\r\n/u);
  assert.match(await call(port, "POST", "/v1/responses", "{}"), /Only muse- models run for Muse\r\n/u);
  assert.equal(seen.length, 1);
});

void test("Muse's continued, chunked request is checked whole and its answer streams back", OPTIONS, async context => {
  const { promise: firstRead, resolve: sawFirst } = Promise.withResolvers<void>();
  let received = "";
  const port = await gemini(context, (incoming, response) => {
    incoming.on("data", (data: Buffer) => { received += data.toString(); });
    incoming.once("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: first\n\n");
      void firstRead.then(() => { response.end("data: last\n\n"); });
    });
  });
  const outgoing = request({ host: "127.0.0.1", port, method: "POST", path: "/v1/responses",
    headers: { expect: "100-continue", "transfer-encoding": "chunked" } });
  const result = once(outgoing, "response");
  outgoing.flushHeaders();
  await once(outgoing, "continue");
  outgoing.write('{"model":');
  outgoing.end('"muse-spark"}');
  const [response] = await result as [IncomingMessage];
  let answer = "";
  for await (const data of response) { answer += String(data); sawFirst(); }
  assert.deepEqual([received, answer], ['{"model":"muse-spark"}', "data: first\n\ndata: last\n\n"]);
  // Over Gemini's limit, through both ends.
  const relay = await openLaneIngress({ protocol: "gemini-relay", upstreamPort: await listen(context, (incoming, response) => {
    let size = 0;
    incoming.on("data", (data: Buffer) => { size += data.length; });
    incoming.once("end", () => { response.end(String(size)); });
  }), readKey: () => undefined });
  context.after(relay.close);
  const through = await openLaneIngress({ protocol: "gemini", upstreamPort: relay.port, readKey: () => "test-placeholder" });
  context.after(through.close);
  const whole = JSON.stringify({ model: "muse-spark", input: "x".repeat(GEMINI_BODY_LIMIT) });
  const long = request({ host: "127.0.0.1", port: through.port, method: "POST", path: "/v1/responses" });
  const passed = once(long, "response");
  long.end(whole);
  const [accepted] = await passed as [IncomingMessage];
  assert.equal(Buffer.concat(await Array.fromAsync(accepted as AsyncIterable<Buffer>)).toString(), String(whole.length));
  const large = request({ host: "127.0.0.1", port, method: "POST", path: "/v1/responses" });
  const refused = once(large, "response");
  large.write(Buffer.alloc(PAID_CODEX_BODY_LIMIT));
  large.end("extra");
  const [tooLarge] = await refused as [IncomingMessage];
  assert.equal(tooLarge.statusCode, 413);
  assert.equal(Buffer.concat(await Array.fromAsync(tooLarge as AsyncIterable<Buffer>)).toString(), "Muse request too large");
  const answerTo = async (...parts: (string | Buffer)[]) => {
    const sent = request({ host: "127.0.0.1", port, method: "POST", path: "/v1/responses" });
    const answered = once(sent, "response");
    for (const part of parts) sent.write(part);
    sent.end();
    const [reply] = await answered as [IncomingMessage];
    return [reply.statusCode, Buffer.concat(await Array.fromAsync(reply as AsyncIterable<Buffer>)).toString()];
  };
  received = "";
  // Under the limit as sent, over it once every invalid byte is written as three.
  assert.deepEqual(await answerTo('{"model":"muse-spark","input":"', Buffer.alloc(PAID_CODEX_BODY_LIMIT / 3, 0xff), '"}'),
    [413, "Muse request too large"]);
  // Parses, but is too deep to be written anew.
  const depth = 1_000_000;
  assert.deepEqual(await answerTo('{"model":"muse-spark","input":', "[".repeat(depth), "]".repeat(depth), "}"),
    [502, "Muse request failed (unreadable)"]);
  const broken = connect(port, "127.0.0.1");
  broken.end('POST /v1/responses HTTP/1.1\r\nHost: port\r\nContent-Length: 100\r\n\r\n{"model":"muse-spark"}');
  await once(broken.resume(), "close");
  assert.equal(received, "");
});
