#!/usr/bin/env node

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFleetCredential } from "@cairn/critic-harness";
import { FLEET_REVIEW_TOKEN_FILE_NAME } from "@cairn/contract/host-state-list";
import { once } from "node:events";
import type { Server, ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { after, test } from "node:test";

import { readReviewGatewayModels } from "../src/yo-adapter/model-list.ts";
import { REVIEW_MODEL_IDS } from "../src/yo-adapter/request-body-policy.ts";
import { HANG_CEILING_MS, SteppedClock } from "./fixtures/yo-adapter/test-support.mts";
import { createRequestPolicyServer, REQUEST_LIMITS, type ReviewUpstream } from "../src/yo-adapter/request-policy.ts";

const TOKEN = "review-token-for-tests";
const HOST = "Host: 127.0.0.1:4242";
const AUTH = `Authorization: Bearer ${TOKEN}`;
const GOOD_BODY = JSON.stringify({ model: "glm-5.3", messages: [{ role: "user", content: "hello" }], max_tokens: 100 });
const LISTING = { data: REVIEW_MODEL_IDS.map((id) => ({ id })) };

/** The stand-in for yo. `calls` is counted here, independently of the policy under test. */
class FakeUpstream implements ReviewUpstream {
  calls = { models: 0, complete: 0 };
  payloads: string[] = [];
  listing: unknown = LISTING;
  hold: Promise<void> | undefined;
  private waiting: { count: number; kind: "models" | "complete" | "any"; resolve: () => void } | undefined;

  models = async (): Promise<unknown> => {
    this.calls.models += 1;
    this.notify();
    await this.hold;
    if (this.listing instanceof Error) {
      throw this.listing;
    }
    return this.listing;
  };

  complete = async (request: { payload: string }, response: ServerResponse, signal: AbortSignal): Promise<void> => {
    this.calls.complete += 1;
    this.payloads.push(request.payload);
    this.notify();
    if (this.hold) await Promise.race([this.hold, once(signal, "abort")]);
    if (!signal.aborted) {
      const body = '{"answer":1}';
      response.writeHead(200, { Connection: "close", "Content-Type": "application/json", "Content-Length": body.length }).end(body);
    }
  };

  /** Resolves once the target number of calls of this type (completions by default) reach yo. */
  reached(count: number, kind: "models" | "complete" | "any" = "complete"): Promise<void> {
    return this.countOf(kind) >= count ? Promise.resolve() : new Promise((resolve) => (this.waiting = { count, kind, resolve }));
  }

  private countOf(kind: "models" | "complete" | "any"): number {
    return kind === "any" ? this.calls.models + this.calls.complete : this.calls[kind];
  }

  private notify(): void {
    if (this.waiting && this.countOf(this.waiting.kind) >= this.waiting.count) {
      this.waiting.resolve();
    }
  }
}

const servers: Server[] = [];
after(() => servers.forEach((server) => {
  server.closeAllConnections();
  server.close();
}));

async function start(): Promise<{ port: number; server: Server; clock: SteppedClock; upstream: FakeUpstream }> {
  const clock = new SteppedClock();
  const upstream = new FakeUpstream();
  const tokenSha256 = createHash("sha256").update(TOKEN).digest();
  const server = createRequestPolicyServer({ tokenSha256, clock }, upstream);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, server, clock, upstream };
}

function open(port: number): Socket {
  return connect(port, "127.0.0.1");
}

/** Everything the server sends before it closes the connection. */
function readUntilClosed(socket: Socket): Promise<string> {
  const chunks: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  socket.on("error", () => undefined);
  return new Promise((resolve) => socket.on("close", () => resolve(Buffer.concat(chunks).toString("latin1"))));
}

function exchange(port: number, bytes: string | Buffer): Promise<string> {
  const socket = open(port);
  const reply = readUntilClosed(socket);
  socket.write(bytes);
  return reply;
}

/** Provides the next connection's server-side reads and end as events a test can wait on instead of using a delay. */
function watchNextConnection(server: Server): { nextRead: () => Promise<void> } {
  let wake = (): void => undefined;
  server.once("connection", (socket) => {
    socket.on("data", () => wake());
  });
  return { nextRead: () => new Promise<void>((resolve) => (wake = resolve)) };
}

/** Polls until the server holds no open connections, meaning every response has closed. */
async function untilNoConnections(server: Server): Promise<void> {
  for (;;) {
    const open = await new Promise<number>((resolve) => server.getConnections((_error, count) => resolve(count)));
    if (open === 0) {
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

const statusOf = (reply: string): number => Number(/^HTTP\/1\.1 (\d{3})/.exec(reply)?.[1] ?? 0);

function http(line: string, headers: string[], body = ""): string {
  return `${line}\r\n${headers.join("\r\n")}\r\n\r\n${body}`;
}

function post(headers: string[], body = GOOD_BODY): string {
  return http("POST /v1/chat/completions HTTP/1.1", [HOST, AUTH, `Content-Length: ${Buffer.byteLength(body)}`, ...headers], body);
}

const JSON_TYPE = "Content-Type: application/json";
const GET_MODELS = http("GET /v1/models HTTP/1.1", [HOST, AUTH]);

void test("a valid models request and a valid completion each reach yo once, then the connection closes", { timeout: HANG_CEILING_MS }, async () => {
  const { port, upstream } = await start();
  const models = await exchange(port, GET_MODELS);
  assert.equal(statusOf(models), 200);
  assert.match(models, /Connection: close/i);
  assert.deepEqual((JSON.parse(models.split("\r\n\r\n")[1] ?? "") as { data: { id: string }[] }).data.map((entry) => entry.id), [...REVIEW_MODEL_IDS]);
  const completion = await exchange(port, post([JSON_TYPE]));
  assert.equal(statusOf(completion), 200);
  assert.deepEqual(upstream.calls, { models: 1, complete: 1 });
  assert.deepEqual(upstream.payloads, [GOOD_BODY]);
});

void test("review settings read the authenticated filtered model catalogue", { timeout: HANG_CEILING_MS }, async context => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "review-catalogue-")));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, FLEET_REVIEW_TOKEN_FILE_NAME), TOKEN, { mode: 0o600 });
  const credential = () => process.platform === "darwin" ? readFleetCredential(directory) : TOKEN;
  const { port, upstream } = await start();
  upstream.listing = { data: [...REVIEW_MODEL_IDS, "glm-5.3", "upstream-only"].map(id => ({ id })) };
  assert.deepEqual(await readReviewGatewayModels(port, credential), [...REVIEW_MODEL_IDS, "glm-5.3"]);
  upstream.listing = { data: [{ id: "glm-5.3" }] };
  assert.equal(await readReviewGatewayModels(port, credential), undefined);
  assert.equal(await readReviewGatewayModels(port, () => "wrong-fixture-token"), undefined);
  assert.equal(upstream.calls.models, 2);
});

void test("a listing missing MiniMax keeps the gateway ready for other seats and the judge", { timeout: HANG_CEILING_MS }, async () => {
  const { port, upstream } = await start();
  const available = ["glm-5.3", "ember-1", "qwen3.8-2.4t-a95b", "deepseek-v4.1-flash-1214", "kimi-k3.1-pro", "deepseek-v4.1-flash-1017"];
  upstream.listing = { data: available.map(id => ({ id })) };
  const models = await exchange(port, GET_MODELS);
  assert.equal(statusOf(models), 200);
  assert.deepEqual((JSON.parse(models.split("\r\n\r\n")[1] ?? "") as { data: { id: string }[] }).data.map(({ id }) => id).sort(), available.toSorted());
  const payloads = available.map(model => JSON.stringify({ model, messages: [{ role: "user", content: "hello" }] }));
  for (const payload of payloads) {
    assert.equal(statusOf(await exchange(port, post([JSON_TYPE], payload))), 200);
  }
  assert.deepEqual(upstream.payloads, payloads);
});

void test("a request outside the framing, header or credential policy is refused and never reaches yo", { timeout: HANG_CEILING_MS }, async () => {
  const withType = (type: string): string => post([`Content-Type: ${type}`]);
  const invalidUtf8 = Buffer.concat([Buffer.from('{"model":"glm-5.3","messages":[{"role":"user","content":"'), Buffer.from([0xff]), Buffer.from('"}]}')]);
  const goodPost = (line: string): string => http(line, [HOST, AUTH, JSON_TYPE, `Content-Length: ${Buffer.byteLength(GOOD_BODY)}`], GOOD_BODY);
  const refused: Record<string, string | Buffer> = {
    "POST to the models path": goodPost("POST /v1/models HTTP/1.1"),
    "POST completions with a trailing slash": goodPost("POST /v1/chat/completions/ HTTP/1.1"),
    "POST completions with a query": goodPost("POST /v1/chat/completions?stream=1 HTTP/1.1"),
    "GET on the completions path": http("GET /v1/chat/completions HTTP/1.1", [HOST, AUTH]),
    "folded User-Agent": http("GET /v1/models HTTP/1.1", [HOST, AUTH, "User-Agent: a\r\n b"]),
    "folded Host": http("GET /v1/models HTTP/1.1", ["Host: 127.0.0.1:4242\r\n .evil", AUTH]),
    "folded Authorization": http("GET /v1/models HTTP/1.1", [HOST, `${AUTH}\r\n tail`]),
    "fold that smuggles a header": http("GET /v1/models HTTP/1.1", [HOST, AUTH, "User-Agent: ok\r\n X-Smuggled: 1"]),
    "tab fold": http("GET /v1/models HTTP/1.1", [HOST, AUTH, "User-Agent: a\r\n\tb"]),
    "bare LF line endings": `GET /v1/models HTTP/1.1\n${HOST}\n${AUTH}\n\n`,
    "HTTP/1.0": http("GET /v1/models HTTP/1.0", [HOST, AUTH]),
    "HTTP/2 preface": "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n",
    "encoded path": http("GET /v1/%6dodels HTTP/1.1", [HOST, AUTH]),
    "dot segment": http("GET /v1/../v1/models HTTP/1.1", [HOST, AUTH]),
    "trailing slash": http("GET /v1/models/ HTTP/1.1", [HOST, AUTH]),
    "query string": http("GET /v1/models?a=1 HTTP/1.1", [HOST, AUTH]),
    "absolute-form target": http("GET http://127.0.0.1:4242/v1/models HTTP/1.1", [HOST, AUTH]),
    "other method": http("DELETE /v1/models HTTP/1.1", [HOST, AUTH]),
    "CONNECT": http("CONNECT 127.0.0.1:4141 HTTP/1.1", [HOST, AUTH]),
    "upgrade": http("GET /v1/models HTTP/1.1", [HOST, AUTH, "Connection: Upgrade", "Upgrade: websocket"]),
    "chunked with trailers": http("POST /v1/chat/completions HTTP/1.1", [HOST, AUTH, JSON_TYPE, "Transfer-Encoding: chunked", "Trailer: X"], "0\r\nX: 1\r\n\r\n"),
    "duplicate Authorization": http("GET /v1/models HTTP/1.1", [HOST, AUTH, AUTH]),
    "conflicting Content-Length": http("POST /v1/chat/completions HTTP/1.1", [HOST, AUTH, JSON_TYPE, "Content-Length: 5", "Content-Length: 6"], "hello!"),
    "Expect 100-continue": post([JSON_TYPE, "Expect: 100-continue"]),
    "other Expect": post([JSON_TYPE, "Expect: something"]),
    "unlisted header": http("GET /v1/models HTTP/1.1", [HOST, AUTH, "X-Forwarded-For: 127.0.0.1"]),
    "Connection nominating Authorization": http("GET /v1/models HTTP/1.1", [HOST, AUTH, "Connection: Authorization"]),
    "wrong Host": http("GET /v1/models HTTP/1.1", ["Host: [::1]:4242", AUTH]),
    "invalid loopback port": http("GET /v1/models HTTP/1.1", ["Host: 127.0.0.1:65536", AUTH]),
    "header block over 16 KiB": http("GET /v1/models HTTP/1.1", [HOST, AUTH, `User-Agent: ${"a".repeat(17_000)}`]),
    "GET with a Content-Length": http("GET /v1/models HTTP/1.1", [HOST, AUTH, "Content-Length: 0"]),
    "POST without Content-Length": http("POST /v1/chat/completions HTTP/1.1", [HOST, AUTH, JSON_TYPE]),
    "signed Content-Length": http("POST /v1/chat/completions HTTP/1.1", [HOST, AUTH, JSON_TYPE, "Content-Length: +5"], "hello"),
    "text/plain": withType("text/plain"),
    "other charset": withType("application/json; charset=latin1"),
    "second parameter": withType("application/json; charset=utf-8; boundary=x"),
    "look-alike media type": withType("application/jsonx"),
    "body that is not JSON": post([JSON_TYPE], "not json"),
    "body that is not UTF-8": Buffer.concat([Buffer.from(http("POST /v1/chat/completions HTTP/1.1", [HOST, AUTH, JSON_TYPE, `Content-Length: ${invalidUtf8.length}`])), invalidUtf8]),
    "body outside the allowlist": post([JSON_TYPE], JSON.stringify({ model: "glm-5.3", messages: [{ role: "user", content: "x" }], base_url: "http://127.0.0.1:9" })),
  };
  const { port, upstream } = await start();
  for (const [name, bytes] of Object.entries(refused)) {
    const status = statusOf(await exchange(port, bytes));
    assert.ok(status >= 400 && status < 600, `${name}: answered ${status}`);
  }
  assert.deepEqual(upstream.calls, { models: 0, complete: 0 });
  const oversized = http("POST /v1/chat/completions HTTP/1.1", [HOST, AUTH, JSON_TYPE, `Content-Length: ${4 * 1024 * 1024 + 1}`]);
  assert.equal(statusOf(await exchange(port, oversized)), 413);
  for (const type of ["Application/JSON; charset=UTF-8", "application/json ;charset=utf-8"]) {
    assert.equal(statusOf(await exchange(port, withType(type))), 200, type);
  }
});

void test("a token hash that is not 32 bytes is refused at construction", () => {
  const config = { authorities: [], tokenSha256: Buffer.alloc(31), clock: new SteppedClock() };
  assert.throws(() => createRequestPolicyServer(config, new FakeUpstream()), /32 bytes/);
});

void test("a missing, malformed or wrong bearer is refused with 401 before any body is read", { timeout: HANG_CEILING_MS }, async () => {
  const { port, upstream } = await start();
  const authorizations = [undefined, "Basic dXNlcjpwYXNz", "Bearer", "Bearer a b", `Bearer ${TOKEN}x`, "Bearer wrong", `Token ${TOKEN}`];
  for (const authorization of authorizations) {
    const headers = authorization === undefined ? [HOST] : [HOST, `Authorization: ${authorization}`];
    assert.equal(statusOf(await exchange(port, http("GET /v1/models HTTP/1.1", headers))), 401, String(authorization));
  }
  assert.equal(statusOf(await exchange(port, http("POST /v1/chat/completions HTTP/1.1", [HOST, "Authorization: Bearer wrong", JSON_TYPE, "Content-Length: 1000"]))), 401);
  assert.equal(statusOf(await exchange(port, http("GET /v1/models HTTP/1.1", [HOST, `authorization: bEaReR ${TOKEN}`]))), 200);
  assert.deepEqual(upstream.calls, { models: 1, complete: 0 });
});

void test("a listing missing a model, malformed or unreachable answers models-unavailable, and a yo failure answers yo-refused", { timeout: HANG_CEILING_MS }, async () => {
  const { port, upstream } = await start();
  for (const listing of [{ data: LISTING.data.slice(1) }, { data: [...LISTING.data, LISTING.data[0]] }, "garbage", new Error("down")]) {
    upstream.listing = listing;
    const reply = await exchange(port, GET_MODELS);
    assert.equal(statusOf(reply), 503);
    assert.match(reply, /models-unavailable/);
  }
  upstream.complete = () => Promise.reject(new Error("secret diagnostic"));
  const failed = await exchange(port, post([JSON_TYPE]));
  assert.equal(statusOf(failed), 502);
  assert.doesNotMatch(failed, /secret diagnostic/);
});

void test("a second request in the same write is refused with the first, and a late one finds the connection closed", { timeout: HANG_CEILING_MS }, async () => {
  const { port, upstream } = await start();
  const unauthenticated = http("GET /v1/models HTTP/1.1", [HOST]);
  for (const second of [GET_MODELS, unauthenticated]) {
    assert.ok(statusOf(await exchange(port, GET_MODELS + second)) >= 400);
    assert.ok(statusOf(await exchange(port, post([JSON_TYPE]) + second)) >= 400);
  }
  assert.deepEqual(upstream.calls, { models: 0, complete: 0 });
  const socket = open(port);
  const reply = readUntilClosed(socket);
  socket.write(GET_MODELS);
  await new Promise<void>((resolve) => socket.once("data", () => resolve()));
  socket.write(GET_MODELS);
  assert.equal(statusOf(await reply), 200);
  assert.equal(upstream.calls.models, 1);
});

void test("bytes after a valid request of any kind refuse it before yo, and one lone CRLF is tolerated", { timeout: HANG_CEILING_MS }, async () => {
  const { port, upstream } = await start();
  const trailing: Record<string, string> = {
    "garbage": "garbage\r\n\r\n",
    "a partial second request": "GET /v1/mo",
    "a partial second POST": "POST /v1",
    "a second request line with no headers": "GET /v1/models HTTP/1.1\r\n",
    "CONNECT as the second request": `CONNECT 127.0.0.1:4141 HTTP/1.1\r\n${HOST}\r\n\r\n`,
    "an upgrade as the second request": `GET /v1/models HTTP/1.1\r\n${HOST}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
    "two CRLFs": "\r\n\r\n",
  };
  for (const [name, extra] of Object.entries(trailing)) {
    for (const first of [GET_MODELS, post([JSON_TYPE])]) {
      const reply = await exchange(port, first + extra);
      assert.ok(statusOf(reply) >= 400, `${name} after ${first.slice(0, 4)} answered ${statusOf(reply)}`);
    }
  }
  assert.deepEqual(upstream.calls, { models: 0, complete: 0 });
  assert.equal(statusOf(await exchange(port, `${GET_MODELS}\r\n`)), 200);
  assert.equal(statusOf(await exchange(port, `${post([JSON_TYPE])}\r\n`)), 200);
  assert.deepEqual(upstream.calls, { models: 1, complete: 1 });
});

void test("a header block or body that is still incomplete when its deadline passes is answered 408 and never reaches yo", { timeout: HANG_CEILING_MS }, async () => {
  const { port, clock, upstream } = await start();
  const slowHeaders = open(port);
  const headerReply = readUntilClosed(slowHeaders);
  slowHeaders.write("GET /v1/models HTTP/1.1\r\nHost: 127.0.0");
  await clock.registered(1);
  clock.step(4_999);
  slowHeaders.write(".1:4242\r\n");
  clock.step(1);
  assert.equal(statusOf(await headerReply), 408);
  const slowBody = open(port);
  const bodyReply = readUntilClosed(slowBody);
  slowBody.write(post([JSON_TYPE]).slice(0, -20));
  await clock.registered(3);
  clock.step(30_000);
  assert.equal(statusOf(await bodyReply), 408);
  assert.deepEqual(upstream.calls, { models: 0, complete: 0 });
});

void test("the last idle connection is admitted, a sent request frees its slot once, and the exchange limit is the most in flight", { timeout: HANG_CEILING_MS }, async () => {
  const { port, clock, upstream } = await start();
  const { unauthenticated, active } = REQUEST_LIMITS;
  const idle = Array.from({ length: unauthenticated }, () => open(port));
  await clock.registered(unauthenticated);
  assert.equal(statusOf(await exchange(port, GET_MODELS)), 503);
  const first = idle[0] as Socket;
  const firstReply = readUntilClosed(first);
  first.write(GET_MODELS);
  assert.equal(statusOf(await firstReply), 200);
  const extra = open(port);
  const extraReply = readUntilClosed(extra);
  await clock.registered(unauthenticated + 1);
  assert.equal(statusOf(await exchange(port, GET_MODELS)), 503);
  extra.write(GET_MODELS);
  assert.equal(statusOf(await extraReply), 200);
  // Sending a request frees a connection's slot at admission, so each reply below means its slot is already free.
  await Promise.all(idle.slice(1).map((socket) => {
    const reply = readUntilClosed(socket);
    socket.write(GET_MODELS);
    return reply;
  }));
  let release = (): void => undefined;
  upstream.hold = new Promise((resolve) => (release = resolve));
  const held = Array.from({ length: active }, () => exchange(port, post([JSON_TYPE])));
  await upstream.reached(active);
  clock.step(5_001);
  assert.equal(statusOf(await exchange(port, post([JSON_TYPE]))), 503);
  assert.equal(upstream.calls.complete, active);
  // The admitted connections hold no pre-auth slot, so a full set of idle ones is admitted.
  const more = Array.from({ length: unauthenticated }, () => open(port));
  await clock.registered(clock.armed + unauthenticated);
  release();
  assert.deepEqual((await Promise.all(held)).map(statusOf), Array(active).fill(200));
  const lastReply = readUntilClosed(more[0] as Socket);
  (more[0] as Socket).write(post([JSON_TYPE]));
  assert.equal(statusOf(await lastReply), 200);
  more.forEach((socket) => socket.destroy());
});

void test("clients that disconnect after dispatch release their slots before yo answers", { timeout: HANG_CEILING_MS }, async () => {
  const { port, server, upstream } = await start();
  let release = (): void => undefined;
  upstream.hold = new Promise((resolve) => (release = resolve));
  const clients = Array.from({ length: REQUEST_LIMITS.active }, () => {
    const socket = open(port);
    socket.on("error", () => undefined);
    socket.write(post([JSON_TYPE]));
    return socket;
  });
  await upstream.reached(REQUEST_LIMITS.active);
  clients.forEach((socket) => socket.resetAndDestroy());
  await untilNoConnections(server);
  upstream.hold = undefined;
  assert.equal(statusOf(await exchange(port, post([JSON_TYPE]))), 200);
  assert.equal(upstream.calls.complete, REQUEST_LIMITS.active + 1);
  release();
});

void test("bytes that arrive after dispatch destroy the socket with no response, and yo is still called once", { timeout: HANG_CEILING_MS }, async () => {
  const afterDispatch: Record<string, string[]> = {
    "a partial second request": ["GET /v1/mo"],
    "two CRLFs sent one at a time": ["\r\n", "\r\n"],
    "garbage": ["garbage\r\n\r\n"],
    "CONNECT": [`CONNECT 127.0.0.1:4141 HTTP/1.1\r\n${HOST}\r\n\r\n`],
    "an upgrade": [`GET /v1/models HTTP/1.1\r\n${HOST}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`],
  };
  for (const [name, writes] of Object.entries(afterDispatch)) {
    for (const first of [GET_MODELS, post([JSON_TYPE])]) {
      const { port, upstream } = await start();
      let release = (): void => undefined;
      upstream.hold = new Promise((resolve) => (release = resolve));
      const socket = open(port);
      const reply = readUntilClosed(socket);
      socket.write(first);
      await upstream.reached(1, "any");
      for (const bytes of writes) {
        await new Promise<void>((resolve) => socket.write(bytes, () => resolve()));
      }
      assert.equal(await reply, "", `${name} after ${first.slice(0, 4)}`);
      release();
      assert.equal(upstream.calls.models + upstream.calls.complete, 1);
    }
  }
});

void test("one CRLF split across reads after dispatch is tolerated, and the response still arrives", { timeout: HANG_CEILING_MS }, async () => {
  for (const request of [GET_MODELS, post([JSON_TYPE])]) {
    const { port, server, upstream } = await start();
    let release = (): void => undefined;
    upstream.hold = new Promise((resolve) => (release = resolve));
    const watch = watchNextConnection(server);
    const socket = open(port);
    const reply = readUntilClosed(socket);
    socket.write(request);
    await upstream.reached(1, "any");
    for (const bytes of ["\r", "\n"]) {
      const read = watch.nextRead();
      socket.write(bytes);
      await read;
    }
    release();
    assert.equal(statusOf(await reply), 200, request.slice(0, 4));
    assert.equal(upstream.calls.models + upstream.calls.complete, 1);
  }
});

void test("a complete body ends its deadline, so stepping the clock past it while yo is pending changes nothing", { timeout: HANG_CEILING_MS }, async () => {
  const { port, clock, upstream } = await start();
  let release = (): void => undefined;
  upstream.hold = new Promise((resolve) => (release = resolve));
  const socket = open(port);
  const reply = readUntilClosed(socket);
  socket.write(post([JSON_TYPE]));
  await upstream.reached(1);
  clock.step(60_000);
  release();
  assert.equal(statusOf(await reply), 200);
  assert.equal(upstream.calls.complete, 1);
});
