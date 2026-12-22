import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { ClientRequest, createServer, get, request, type IncomingMessage, type RequestListener } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { GEMINI_BODY_LIMIT } from "../src/model-gateway/gemini-ingress.ts";
import { ModelGateway } from "../src/model-gateway/index.ts";
import { openLaneIngress } from "../src/model-gateway/lane-ingress.ts";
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

void test("Gemini admits exactly the native methods and approved model IDs", OPTIONS, async context => {
  const acceptedModels = [
    "gemini-4-neon", "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh",
    "gemini-3.1-flash-lite-preview", "gemini-4-hydrogen", "gemini-3.8-flash",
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
    ["GET", CATALOG + "/gemini-unknown"], ["POST", MODEL + ":other"], ["GET", MODEL + "/"],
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
  return { status: response.statusCode, body, continued };
}

void test("Gemini returns an early 401 without telling the client to upload", OPTIONS, async context => {
  const reject: RequestListener = (_incoming, response) => {
    response.writeHead(401, { connection: "close" });
    response.end("revoked key");
  };
  const upstreamPort = await listen(context, reject, reject);
  assert.deepEqual(await expectRefusal(context, upstreamPort), { status: 401, body: "revoked key", continued: false });
});

void test("Gemini returns 502 without telling the client to upload when upstream is unreachable", OPTIONS, async context => {
  assert.deepEqual(await expectRefusal(context, await freePort()), { status: 502, body: "Gemini upstream unavailable", continued: false });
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
  const finished = channel("http.server.response.finish");
  let uploadCompleteAtReplyEnd: boolean | undefined;
  const observeFinish = (message: unknown): void => {
    const { request: incoming } = message as { request: IncomingMessage };
    if (incoming.socket.localPort === ingress.port) uploadCompleteAtReplyEnd = incoming.complete;
  };
  finished.subscribe(observeFinish);
  context.after(() => { finished.unsubscribe(observeFinish); });
  const outgoing = request({ host: "127.0.0.1", port: ingress.port, method: "POST", path: MODEL + ":generateContent",
    headers: { "content-length": 1024 * 1024 }, signal: context.signal });
  context.after(() => { outgoing.destroy(); });
  const result = once(outgoing, "response");
  const prefix = Buffer.from("first byte reaches upstream");
  outgoing.write(prefix);
  const [response] = await result.finally(finishReply) as [IncomingMessage];
  assert.equal(response.statusCode, 429);
  assert.equal(emittedWriteError, true);
  assert.equal(response.headers["retry-after"], "10");
  const [body] = await Promise.all([
    Array.fromAsync(response as AsyncIterable<Buffer>),
    upstreamClosed.then(() => { outgoing.end(Buffer.alloc(1024 * 1024 - prefix.length)); }),
  ]);
  const bytes = Buffer.concat(body);
  assert.equal(bytes.toString(), replyBody);
  assert.equal(uploadCompleteAtReplyEnd, true);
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
});

void test("Gemini closes on an early 401 or a missing-key refusal only after the lane's upload", OPTIONS, async context => {
  const reject: RequestListener = (_incoming, response) => {
    response.writeHead(401, { connection: "close" });
    response.end("revoked key");
  };
  const upstreamPort = await listen(context, reject, reject);
  const rows: Array<[string, boolean]> = [];
  for (const [detail, readKey] of [["revoked key", () => "test-placeholder"], ["Gemini client key unavailable", () => undefined]] as const) {
    const ingress = await openLaneIngress({ protocol: "gemini", upstreamPort, readKey });
    context.after(ingress.close);
    const { promise: socketClosed, resolve: recordClose } = Promise.withResolvers<boolean>();
    const finished = channel("http.server.response.finish");
    const observeFinish = (message: unknown): void => {
      const { request: incoming } = message as { request: IncomingMessage };
      if (incoming.socket.localPort === ingress.port) incoming.socket.once("close", () => recordClose(incoming.complete));
    };
    finished.subscribe(observeFinish);
    context.after(() => { finished.unsubscribe(observeFinish); });
    // A bare socket keeps uploading after the reply, so only the ingress can close early.
    const lane = connect({ host: "127.0.0.1", port: ingress.port });
    context.after(() => { lane.destroy(); });
    const { promise: replied, resolve: sawReply } = Promise.withResolvers<void>();
    let reply = "";
    lane.on("data", (chunk: Buffer) => {
      reply += chunk.toString();
      if (reply.includes(detail)) sawReply();
    });
    lane.write(head("POST", MODEL + ":generateContent", "Content-Length: 1048576\r\n"));
    lane.write(Buffer.alloc(512 * 1024));
    await replied;
    lane.write(Buffer.alloc(512 * 1024));
    rows.push([detail, await socketClosed]);
  }
  assert.deepEqual(rows, [["revoked key", true], ["Gemini client key unavailable", true]]);
});
