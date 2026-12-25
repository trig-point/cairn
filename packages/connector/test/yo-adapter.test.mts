import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { text } from "node:stream/consumers";

import { ABORT_FLUSH_MILLISECONDS, createReviewAdapter, RESPONSE_DEADLINES, STOP_MILLISECONDS, STOP_TIMEOUT } from "../src/yo-adapter/adapter.ts";
import { commandFor, COMPLETION_BODY, REVIEW_TOKEN, tokenSha256, YO_SECRET } from "./fixtures/yo-adapter/adapter-peer.mts";
import { HANG_CEILING_MS, listen, SteppedClock } from "./fixtures/yo-adapter/test-support.mts";
import { readAdapterConfig } from "../src/yo-adapter/adapter-config.ts";
import { createLoginAlert, serviceLoginAlert } from "../src/yo-adapter/login-alert.ts";
import { createYoCredential, YO_SECRET_MILLISECONDS } from "../src/yo-adapter/yo-credential.ts";
import { REQUEST_LIMITS } from "../src/yo-adapter/request-policy.ts";

const PLACES = REQUEST_LIMITS.active;
const skip = process.platform === "win32" && "The yo adapter runs on macOS";
const options = { timeout: HANG_CEILING_MS, skip };
const listing = JSON.stringify({ data: ["glm-5.3", "deepseek-v4.1-flash-1214", "kimi-k3.1-pro", "minimax-m3.1-flash", "ember-1", "qwen3.8-2.4t-a95b"].map((id) => ({ id })) });
const completionHeaders = { Authorization: `Bearer ${REVIEW_TOKEN}`, "Content-Type": "application/json" };

void test("the service reads only owner-private config with the fixed yo origin and explicit limits", { skip }, (context) => {
  const dir = mkdtempSync(join(tmpdir(), "review-fixture-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "adapter.json");
  const settings = {
    listenPort: 4242, tokenSha256: tokenSha256.toString("hex"), yoOrigin: "http://127.0.0.1:4141",
    requestHeaderBytes: 16_384, requestHeaderFields: 32, requestHeaderMilliseconds: 5_000, requestBodyMilliseconds: 30_000,
    requestBodyBytes: 4_194_304, maxUnauthenticated: 16, maxActive: 8, responseHeaderBytes: 16_384, responseHeaderFields: 128,
    responseBytes: 16_777_216, eventBytes: 1_048_576, responseHeaderMilliseconds: 1_200_000, responseIdleMilliseconds: 1_200_000,
    absoluteMilliseconds: 1_200_000, secretMilliseconds: 5_000, stopMilliseconds: 5_000,
  };
  const uid = process.getuid!();
  writeFileSync(path, JSON.stringify(settings), { mode: 0o600 });
  assert.deepEqual(readAdapterConfig(path, uid), { listenPort: 4242, tokenSha256 });
  symlinkSync(path, join(dir, "alias"));
  assert.throws(() => readAdapterConfig(join(dir, "alias"), uid));
  assert.throws(() => readAdapterConfig(path, uid + 1));
  chmodSync(path, 0o644);
  assert.throws(() => readAdapterConfig(path, uid));
  chmodSync(path, 0o600);
});

void test("a profile with only the two settings, or with the limits of an older release, starts", { skip }, (context) => {
  const dir = mkdtempSync(join(tmpdir(), "review-fixture-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "adapter.json");
  const two = { listenPort: 4242, tokenSha256: tokenSha256.toString("hex") };
  for (const profile of [two, { ...two, maxActive: 8, maxUnauthenticated: 16, yoOrigin: "http://127.0.0.1:4141" }]) {
    writeFileSync(path, JSON.stringify(profile), { mode: 0o600 });
    assert.deepEqual(readAdapterConfig(path, process.getuid!()), { listenPort: 4242, tokenSha256 });
  }
});

async function fixture(context: TestContext, credentialRole = "credential", loginAlert?: ReturnType<typeof serviceLoginAlert>) {
  const permits = new EventTarget();
  const calls = new EventTarget();
  const credentials: { pid: number; holder: boolean; response: ServerResponse }[] = [];
  const upstream: ServerResponse[] = [];
  let holdCredential = false;
  const credentialPort = await listen(context, (req, res) => {
    credentials.push({ pid: Number(req.url?.split("/").at(-1)), holder: req.url!.startsWith("/holder/"), response: res });
    if (!holdCredential) res.end(YO_SECRET + "\n");
    permits.dispatchEvent(new Event("request"));
  });
  const upstreamPort = await listen(context, (_req, res) => {
    upstream.push(res);
    calls.dispatchEvent(new Event("request"));
  });
  const clock = new SteppedClock();
  const adapter = createReviewAdapter({ listenPort: 0, tokenSha256 }, { upstreamPort, command: commandFor(credentialPort, credentialRole), clock, ...(loginAlert && { loginAlert }) });
  const stopHolders = () => {
    for (const { holder, pid } of credentials) {
      if (holder) try { process.kill(pid, "SIGKILL"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  };
  context.signal.addEventListener("abort", stopHolders, { once: true });
  context.after(() => {
    context.signal.removeEventListener("abort", stopHolders);
    stopHolders();
  });
  context.after(() => adapter.stop());
  const url = (path: string) => `http://127.0.0.1:${(adapter.server.address() as AddressInfo).port}/v1/${path}`;
  return {
    adapter, clock, credentials, upstream,
    get port() { return (adapter.server.address() as AddressInfo).port; },
    holdCredential() { holdCredential = true; },
    async reached(target: "credential" | "upstream", count: number) {
      const records = target === "credential" ? credentials : upstream;
      while (records.length < count) await once(target === "credential" ? permits : calls, "request");
    },
    models: () => fetch(url("models"), { headers: { Authorization: completionHeaders.Authorization } }),
    stream: () => fetch(url("chat/completions"), {
      method: "POST", headers: completionHeaders, body: JSON.stringify({ ...COMPLETION_BODY, stream: true }),
    }),
  };
}

void test("a withheld credential fails startup at the child deadline without opening upstream or retrying", options, async (context) => {
  const sample = await fixture(context);
  sample.holdCredential();
  const unavailable = assert.rejects(sample.adapter.start(), { message: "gateway-unavailable" });
  await sample.reached("credential", 1);
  const { pid } = sample.credentials[0]!;
  process.kill(pid, 0);
  sample.clock.step(YO_SECRET_MILLISECONDS);
  await unavailable;
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  sample.clock.step(YO_SECRET_MILLISECONDS);
  await sample.adapter.stop();
  assert.equal(sample.adapter.server.listening, false);
  assert.equal(sample.credentials.length, 1);
  assert.equal(sample.upstream.length, 0);
});

void test("timeout and stop reap the credential command when an escaped child holds its stdout open", options, async (context) => {
  const sample = await fixture(context, "credential-escape");
  sample.holdCredential();
  for (const [index, action] of ["timeout", "stop"].entries()) {
    context.signal.throwIfAborted();
    const unavailable = assert.rejects(sample.adapter.start(), { message: "gateway-unavailable" });
    await sample.reached("credential", 2 * (index + 1));
    const attempts = sample.credentials.slice(2 * index);
    const parent = attempts.find(({ holder }) => !holder)!;
    const escaped = attempts.find(({ holder }) => holder)!;
    if (action === "timeout") sample.clock.step(YO_SECRET_MILLISECONDS);
    else await sample.adapter.stop();
    await unavailable;
    assert.throws(() => process.kill(parent.pid, 0), { code: "ESRCH" });
    process.kill(escaped.pid, 0);
    assert.equal(sample.upstream.length, 0);
  }
});

void test("a synchronous credential spawn failure is typed as unavailable", async () => {
  const credentials = createYoCredential(new SteppedClock(), { file: "", args: [] });
  await assert.rejects(credentials.warm(), { message: "gateway-unavailable" });
  assert.throws(() => credentials.get(), { message: "gateway-unavailable" });
  await credentials.stop();
});

void test("stop reports a timeout when close is unconfirmed", options, async (context) => {
  const clock = new SteppedClock();
  const adapter = createReviewAdapter({ listenPort: 0, tokenSha256 }, { clock });
  const close = context.mock.method(adapter.server, "close", () => adapter.server);
  const stopping = adapter.stop();
  const rejected = assert.rejects(stopping, STOP_TIMEOUT);
  assert.equal(close.mock.callCount(), 1);
  clock.step(STOP_MILLISECONDS);
  await rejected;
  assert.equal(adapter.stop(), stopping);
});

void test("downstream FIN preserves the response and the absolute deadline over TCP", options, async (context) => {
  const sample = await fixture(context);
  await sample.adapter.start();
  const body = JSON.stringify(COMPLETION_BODY);
  for (const [index, status] of [200, 504].entries()) {
    const fin = once(sample.adapter.server, "connection").then(([socket]: unknown[]) => once(socket as Socket, "end"));
    const peer = connect(sample.port, "127.0.0.1");
    const closed = once(peer, "close");
    let reply = "";
    peer.on("data", (chunk: Buffer) => { reply += chunk.toString(); });
    peer.end(`POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${REVIEW_TOKEN}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    await fin;
    await Promise.race([sample.reached("upstream", index + 1), closed.then(() => assert.fail("closed after FIN before reaching yo"))]);
    const res = sample.upstream[index]!;
    if (status === 200) res.writeHead(200, { "Content-Type": "application/json" }).end('{"choices":[{"message":{"role":"assistant","content":"synthetic"},"finish_reason":"stop"}]}');
    else sample.clock.step(RESPONSE_DEADLINES.absoluteMilliseconds);
    await closed;
    assert.match(reply, new RegExp(`^HTTP/1.1 ${status} `));
  }
});

void test("a yo redirect fails the exchange, with no follow-up request or credential refresh", options, async (context) => {
  const sample = await fixture(context);
  await sample.adapter.start();
  const call = sample.models();
  await sample.reached("upstream", 1);
  sample.upstream[0]!.writeHead(302, { Location: "/v1/models" }).end();
  const answer = await call;
  assert.equal(answer.status, 503);
  assert.deepEqual(await answer.json(), { error: "models-unavailable" });
  assert.equal(sample.upstream.length, 1);
  assert.equal(sample.credentials.length, 1);
});

void test("a yo close without response headers releases admission before the deadline", options, async (context) => {
  const sample = await fixture(context);
  await sample.adapter.start();
  const pending = Array.from({ length: 8 }, () => sample.stream());
  await sample.reached("upstream", 8);
  await Promise.all(sample.upstream.map((response) => {
    const socket = response.socket!;
    const closed = once(socket, "close");
    socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: fixture\r\n\r\n");
    return closed;
  }));
  await Promise.all(pending.map(async (call) => {
    const response = await call;
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: { code: "yo-refused" } });
  }));
  const next = sample.models();
  await sample.reached("upstream", 9);
  sample.upstream[8]!.writeHead(200, { "Content-Type": "application/json" }).end(listing);
  assert.equal((await next).status, 200);
  assert.equal(sample.clock.now(), 0);
});

void test("a failed operator ask leaves readiness available with the failure reason", options, async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "yo-login-status-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const logged = new EventTarget();
  const log: string[] = [];
  const alert = serviceLoginAlert({
    cliPath: "/fake/cairn",
    stateDirectory: directory,
    invoke: (path) => {
      assert.equal(path, "/fake/cairn");
      return Promise.reject(Object.assign(new Error("failed"), { stderr: "cairn ask: Use --pane to name the posting pane\n" }));
    },
    log: (message: string) => { log.push(message); logged.dispatchEvent(new Event("failed")); },
  });
  const sample = await fixture(context, "credential", alert);

  await sample.adapter.start();
  sample.holdCredential();
  const failed = once(logged, "failed");
  async function expiry(index: number) {
    const call = sample.models();
    await sample.reached("upstream", index + 1);
    sample.upstream[index]!.writeHead(401, { "X-Yo-Llm-Error": "login_required" }).end(expiredBody);
    return await call;
  }
  const first = await expiry(0);
  assert.equal(first.status, 503);
  await first.json();
  await failed;
  await sample.reached("credential", 2);
  const renewed = once(sample.clock.cancelled, String(YO_SECRET_MILLISECONDS));
  sample.credentials[1]!.response.end(YO_SECRET + "\n");
  await renewed;
  const again = once(logged, "failed");
  const answer = await expiry(1);
  assert.equal(answer.status, 503);
  assert.deepEqual(await answer.json(), { error: "yo-login-required", operatorAlert: { sent: false, reason: "posting-pane-required" } });
  await again;
  assert.deepEqual(log, Array<string>(2).fill("review-adapter: yo-login-ask-post-failed (posting-pane-required)"));
});

const expiredBody = '{"error":{"code":"login_required","message":"gateway session expired \u2014 run `yo llm login`","type":"login_required"}}';

function recordLoginAlert(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "yo-login-credential-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const posted: string[] = [];
  const withdrawn: string[] = [];
  const alert = createLoginAlert({
    check: () => Promise.resolve("absent" as const),
    statePath: join(directory, "alert.json"),
    post: (id) => { posted.push(id); return Promise.resolve(); },
    withdraw: (id) => { withdrawn.push(id); return Promise.resolve(); },
    log: (message) => assert.fail(message),
  });
  const expired = context.mock.method(alert, "expired");
  const recovered = context.mock.method(alert, "recovered");
  return { alert, posted, withdrawn, expired, recovered };
}

void test("a late 401 from an older credential leaves the recovered ask closed", options, async (context) => {
  const { alert, posted, withdrawn, expired, recovered } = recordLoginAlert(context);
  const sample = await fixture(context, "credential", alert);
  const expiryHeaders = { "X-Yo-Llm-Error": "login_required" };
  await sample.adapter.start();
  sample.holdCredential();

  const failed = sample.stream();
  await sample.reached("upstream", 1);
  const late = sample.stream();
  await sample.reached("upstream", 2);
  for (const response of sample.upstream) assert.equal(response.req.headers.authorization, "Bearer " + YO_SECRET);
  sample.upstream[0]!.writeHead(401, expiryHeaders).end(expiredBody);
  assert.deepEqual(await (await failed).json(), { error: "yo-login-required" });
  await expired.mock.calls[0]?.result;
  assert.equal(posted.length, 1);

  await sample.reached("credential", 2);
  const renewed = once(sample.clock.cancelled, String(YO_SECRET_MILLISECONDS));
  const refreshedSecret = YO_SECRET + "-refreshed";
  sample.credentials[1]!.response.end(refreshedSecret + "\n");
  await renewed;
  const success = sample.models();
  await sample.reached("upstream", 3);
  assert.equal(sample.upstream[2]!.req.headers.authorization, "Bearer " + refreshedSecret);
  sample.upstream[2]!.writeHead(200, { "Content-Type": "application/json" }).end(listing);
  assert.equal((await success).status, 200);
  await recovered.mock.calls[0]?.result;
  assert.deepEqual(withdrawn, posted);

  sample.upstream[1]!.writeHead(401, expiryHeaders).end(expiredBody);
  assert.equal((await late).status, 503);
  await Promise.all(expired.mock.calls.map(({ result }) => Promise.resolve(result)));
  assert.deepEqual(posted, withdrawn, "the delayed 401 reopened the withdrawn ask");
});

void test("readiness reports sign-in expiry while a rejected credential refreshes", options, async (context) => {
  const { alert, posted, expired } = recordLoginAlert(context);
  const sample = await fixture(context, "credential", alert);
  await sample.adapter.start();
  sample.holdCredential();

  const accepted = sample.models();
  await sample.reached("upstream", 1);
  sample.upstream[0]!.writeHead(200, { "Content-Type": "application/json" }).end(listing);
  assert.equal((await accepted).status, 200);

  const upstreamExpiry = sample.stream();
  await sample.reached("upstream", 2);
  const proxyRejection = sample.models();
  await sample.reached("upstream", 3);
  sample.upstream[2]!.writeHead(401).end();
  assert.deepEqual(await (await proxyRejection).json(), { error: "gateway-unavailable" });
  await sample.reached("credential", 2);
  sample.upstream[1]!.writeHead(401, { "Content-Type": "application/json" }).end(expiredBody);
  assert.deepEqual(await (await upstreamExpiry).json(), { error: "yo-login-required" });

  const readiness = await sample.models();
  assert.equal(readiness.status, 503);
  assert.deepEqual(await readiness.json(), { error: "yo-login-required" });
  await Promise.all(expired.mock.calls.map(({ result }) => Promise.resolve(result)));
  assert.equal(posted.length, 1);
  assert.equal(sample.upstream.length, 3);
});

for (const route of ["models", "stream"] as const) {
  void test(`yo sign-in expiry is named on ${route}`, options, async (context) => {
    const sample = await fixture(context);
    await sample.adapter.start();
    const call = sample[route]();
    await sample.reached("upstream", 1);
    sample.upstream[0]!.writeHead(401, {
      "Content-Type": "application/json", ...route === "stream" && { "X-Yo-Llm-Error": "login_required" },
    }).end(expiredBody);
    const answer = await call;
    assert.equal(answer.status, 503);
    assert.deepEqual(await answer.json(), { error: "yo-login-required" });
  });
}

void test("concurrent and delayed 401s fail each call and share one refresh, with no replay", options, async (context) => {
  const sample = await fixture(context);
  await sample.adapter.start();
  sample.holdCredential();
  const stale = Array.from({ length: 3 }, () => sample.stream());
  await sample.reached("upstream", 3);
  for (const res of sample.upstream.slice(0, 2)) res.writeHead(401).end();
  for (const call of stale.slice(0, 2)) assert.deepEqual(await (await call).json(), { error: "gateway-unavailable" });
  await sample.reached("credential", 2);
  assert.equal((await sample.models()).status, 503);
  assert.equal(sample.upstream.length, 3);
  const renewed = once(sample.clock.cancelled, String(YO_SECRET_MILLISECONDS));
  sample.credentials[1]!.response.end(YO_SECRET + "\n");
  await renewed;
  sample.upstream[2]!.writeHead(401).end();
  assert.equal((await stale[2]!).status, 503);
  const next = sample.models();
  await sample.reached("upstream", 4);
  sample.upstream[3]!.writeHead(200, { "Content-Type": "application/json" }).end(listing);
  assert.equal((await next).status, 200);
  assert.equal(sample.credentials.length, 2);
  assert.equal(sample.upstream.length, 4);
});

void test("disconnect releases a full slot and stop drains downstream sockets, upstream sockets and the refresh child", options, async (context) => {
  const sample = await fixture(context);
  await sample.adapter.start();
  const client = connect(sample.port, "127.0.0.1");
  client.on("error", () => undefined);
  client.write(`GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${REVIEW_TOKEN}\r\n\r\n`);
  await sample.reached("upstream", 1);
  const remaining = Array.from({ length: PLACES - 1 }, () => sample.models().catch(() => undefined));
  await sample.reached("upstream", PLACES);
  const queued = once(sample.adapter.server, "request");
  const reused = sample.models();
  await queued;
  const closed = once(sample.upstream[0]!, "close");
  client.resetAndDestroy();
  await closed;
  await sample.reached("upstream", PLACES + 1);
  sample.holdCredential();
  sample.upstream[PLACES]!.writeHead(401).end();
  assert.equal((await reused).status, 503);
  await sample.reached("credential", 2);
  const sockets = sample.upstream.slice(1, PLACES).map((res) => once(res, "close"));
  const downstream = connect((sample.adapter.server.address() as AddressInfo).port, "127.0.0.1");
  await once(downstream, "connect");
  downstream.on("error", () => undefined);
  const downstreamClosed = new Promise<void>((resolve) => downstream.once("close", () => resolve()));
  await sample.adapter.stop();
  await Promise.all([...sockets, downstreamClosed, ...remaining]);
  assert.throws(() => process.kill(sample.credentials[1]!.pid, 0), { code: "ESRCH" });
  assert.equal(sample.adapter.server.listening, false);
});

async function openStream(sample: Awaited<ReturnType<typeof fixture>>) {
  const body = JSON.stringify({ ...COMPLETION_BODY, stream: true });
  const client = request({
    hostname: "127.0.0.1",
    port: sample.port,
    path: "/v1/chat/completions",
    method: "POST",
    headers: { ...completionHeaders, "Content-Length": Buffer.byteLength(body) },
  });
  const pending = once(client, "response");
  client.end(body);
  await sample.reached("upstream", 1);
  const res = sample.upstream[0]!;
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const frame = 'data: {"choices":[{"delta":{"content":"synthetic"}}]}\n\n';
  res.write(frame);
  const [response] = await pending as [IncomingMessage];
  assert.equal(response.headers["transfer-encoding"], "chunked");
  const reader = response[Symbol.asyncIterator]();
  assert.equal((await reader.next()).done, false);
  return { res, frame, reader };
}

async function requireAborted(reader: AsyncIterator<Buffer>) {
  await assert.rejects(async () => {
    while (!(await reader.next()).done) { /* drain until the transport rejects */ }
  }, { code: "ECONNRESET" });
}

void test("the absolute deadline aborts a chunked stream even while valid frames keep arriving", options, async (context) => {
  const sample = await fixture(context);
  await sample.adapter.start();
  const { res, frame, reader } = await openStream(sample);
  sample.clock.step(RESPONSE_DEADLINES.absoluteMilliseconds - 1);
  res.write(frame);
  assert.equal((await reader.next()).done, false);
  const upstreamClosed = once(res, "close");
  sample.clock.step(1);
  await requireAborted(reader);
  await upstreamClosed;
});

void test("partial stream EOF after delivered content aborts the HTTP response", options, async (context) => {
  const sample = await fixture(context);
  await sample.adapter.start();
  const { res, reader } = await openStream(sample);
  res.end('data: {"choices":');
  await requireAborted(reader);
});

for (const deadline of ["flush", "absolute"] as const) {
  void test(`a held abort-frame write releases its slot at the ${deadline} deadline`, options, async (context) => {
    const sample = await fixture(context);
    await sample.adapter.start();
    const held = new EventTarget();
    const queued = once(held, "abort-frame");
    const accepted = once(sample.adapter.server, "request");
    sample.adapter.server.once("request", (_req, downstream) => {
      const write = downstream.write.bind(downstream) as (...args: unknown[]) => boolean;
      context.mock.method(downstream, "write", (chunk: unknown, ...args: unknown[]) => {
        if (typeof chunk === "string" && chunk.includes('"error":{"code":"yo-response-invalid"}')) {
          held.dispatchEvent(new Event("abort-frame"));
          return true;
        }
        return write(chunk, ...args);
      });
    });
    const { res, reader } = await openStream(sample);
    const [, downstream] = await accepted as [unknown, ServerResponse];
    if (deadline === "absolute") sample.clock.step(RESPONSE_DEADLINES.absoluteMilliseconds - 1);
    const remaining = Array.from({ length: PLACES - 1 }, () => sample.models().catch(() => undefined));
    await sample.reached("upstream", PLACES);
    res.end("event: error\ndata: invalid\n\n");
    await queued;
    const waiting = once(sample.adapter.server, "request");
    const reused = sample.models();
    await waiting;
    assert.equal(sample.upstream.length, PLACES);
    sample.clock.step(deadline === "absolute" ? 1 : ABORT_FLUSH_MILLISECONDS);
    assert.equal(downstream.destroyed, true, `writer still open at the ${deadline} deadline`);
    await requireAborted(reader);
    await sample.reached("upstream", PLACES + 1);
    sample.upstream[PLACES]!.writeHead(200, { "Content-Type": "application/json" }).end(listing);
    assert.equal((await reused).status, 200);
    await sample.adapter.stop();
    await Promise.all(remaining);
  });
}

void test("a refused adapter.json names the failed check and no value from the file", { skip }, (context) => {
  const dir = mkdtempSync(join(tmpdir(), "review-fixture-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "adapter.json");
  const refusal = (text: string) => {
    writeFileSync(path, text, { mode: 0o600 });
    try { readAdapterConfig(path, process.getuid!()); } catch (error) { return (error as Error).message; }
    return "accepted";
  };
  const digest = tokenSha256.toString("hex");
  assert.equal(refusal(`{"tokenSha256":"${digest}",`), "adapter.json is not valid JSON");
  assert.equal(refusal(JSON.stringify({ listenPort: 4242, tokenSha256: "synthetic-not-a-digest" })), "adapter.json tokenSha256 is not a SHA-256 digest");
  assert.equal(refusal(JSON.stringify({ listenPort: 4242, tokenSha256: digest, synthetic: 1 })), "adapter.json has an unknown field");
  assert.equal(refusal(JSON.stringify({ listenPort: 4141, tokenSha256: digest })), "adapter.json listenPort is not a usable port");
});

const completionRequest = (label: string) => {
  const body = JSON.stringify({ ...COMPLETION_BODY, messages: [{ role: "user", content: label }] });
  return `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${REVIEW_TOKEN}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
};

function answerYo(response: ServerResponse) {
  response.writeHead(200, { "Content-Type": "application/json" }).end('{"choices":[{"message":{"role":"assistant","content":"synthetic"},"finish_reason":"stop"}]}');
}

async function askedOfYo(response: ServerResponse) {
  return (JSON.parse(await text(response.req)) as { messages: { content: string }[] }).messages[0]!.content;
}

/** A caller on its own connection, returned once the adapter has its request. */
async function call(sample: Awaited<ReturnType<typeof fixture>>, label: string) {
  const arrived = once(sample.adapter.server, "request");
  const socket = connect(sample.port, "127.0.0.1");
  socket.on("error", () => undefined);
  let reply = "";
  socket.on("data", (chunk: Buffer) => { reply += chunk.toString(); });
  const closed = new Promise<string>((resolve) => socket.once("close", () => resolve(reply)));
  socket.write(completionRequest(label));
  const [, response] = await arrived as [IncomingMessage, ServerResponse];
  return { socket, response, closed };
}

async function fullAdapter(context: TestContext) {
  const sample = await fixture(context);
  await sample.adapter.start();
  const held: Awaited<ReturnType<typeof call>>[] = [];
  for (let index = 0; index < PLACES; index += 1) held.push(await call(sample, `held ${index}`));
  await sample.reached("upstream", PLACES);
  return { sample, held };
}

void test("requests over the limit are answered later, in the order they came", options, async (context) => {
  const { sample, held } = await fullAdapter(context);
  const extra = [await call(sample, "first"), await call(sample, "second"), await call(sample, "third")];
  assert.equal(sample.upstream.length, PLACES);
  for (const [index, label] of ["first", "second", "third"].entries()) {
    answerYo(sample.upstream[index]!);
    await sample.reached("upstream", PLACES + index + 1);
    assert.equal(await askedOfYo(sample.upstream[PLACES + index]!), label);
  }
  for (const response of sample.upstream.slice(3)) answerYo(response);
  for (const caller of [...held, ...extra]) assert.match(await caller.closed, /^HTTP\/1\.1 200 /);
});

void test("five reviewers on each of five machines connect together and none is refused", options, async (context) => {
  const sample = await fixture(context);
  await sample.adapter.start();
  let accepted = 0;
  sample.adapter.server.on("connection", () => { accepted += 1; });
  const sockets = Array.from({ length: 25 }, () => connect(sample.port, "127.0.0.1"));
  while (accepted < sockets.length) await once(sample.adapter.server, "connection");
  const replies = sockets.map((socket, index) => {
    let reply = "";
    socket.on("data", (chunk: Buffer) => { reply += chunk.toString(); });
    const closed = new Promise<string>((resolve) => socket.once("close", () => resolve(reply)));
    socket.write(completionRequest(`reviewer ${index}`));
    return closed;
  });
  await sample.reached("upstream", sockets.length);
  for (const response of sample.upstream) answerYo(response);
  for (const reply of await Promise.all(replies)) assert.match(reply, /^HTTP\/1\.1 200 /);
});

void test("a waiting caller that hangs up leaves the line to the next one", options, async (context) => {
  const { sample } = await fullAdapter(context);
  const gone = await call(sample, "gone");
  await call(sample, "next");
  const left = once(gone.response, "close");
  gone.socket.resetAndDestroy();
  await left;
  answerYo(sample.upstream[0]!);
  await sample.reached("upstream", PLACES + 1);
  assert.equal(await askedOfYo(sample.upstream[PLACES]!), "next");
});

void test("stop ends the waiting requests without sending them to yo", options, async (context) => {
  const { sample } = await fullAdapter(context);
  const waiting = [await call(sample, "first"), await call(sample, "second")];
  await sample.adapter.stop();
  for (const caller of waiting) assert.equal(await caller.closed, "");
  assert.equal(sample.upstream.length, PLACES);
});

void test("a wait as long as a whole exchange ends with a refusal that says the adapter was full", options, async (context) => {
  const { sample } = await fullAdapter(context);
  sample.clock.step(1);
  const waiting = await call(sample, "late");
  answerYo(sample.upstream[0]!);
  await sample.reached("upstream", PLACES + 1);
  const refused = await call(sample, "refused");
  sample.clock.step(RESPONSE_DEADLINES.absoluteMilliseconds);
  const reply = await refused.closed;
  assert.match(reply, /^HTTP\/1\.1 503 /);
  assert.deepEqual(JSON.parse(reply.split("\r\n\r\n")[1]!), { error: "overloaded", message: "Cairn's yo adapter was full" });
  assert.equal(sample.upstream.length, PLACES + 1);
  waiting.socket.destroy();
});
