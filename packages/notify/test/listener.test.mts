import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { SecretValue } from "@cairn/contract/config";
import { startNotificationListener } from "../src/listener.ts";
import { startNotificationWorker } from "../src/worker.ts";
import { NotificationStore } from "../src/store.ts";
import { createNotificationLog, type NotificationLog } from "../src/log.ts";
import { NOTIFICATION_LIMITS as limits } from "../src/limits.ts";
import { assertOwnerOnlyMode, config, event, sandbox, NOTIFICATION_TEST_HANG_CEILING } from "./support.mts";
import { capturedInboxZeroWebhookPayload } from "./support/inbox-zero-webhook.captured.fixture.mts";

void test("real HTTP selects each source header, refuses malformed events, and queues once", { timeout: NOTIFICATION_TEST_HANG_CEILING }, async () => sandbox(async (root) => {
  const settings = config(root);
  const store = new NotificationStore(join(root, "queue.db"));
  const logs: NotificationLog[] = [];
  let wakes = 0;
  const listener = await startNotificationListener({ config: settings, store, log: (entry) => { logs.push(entry); }, wake: () => { wakes += 1; } });
  const origin = `http://127.0.0.1:${listener.port}/webhooks/email`;
  const send = (body: string, auth?: string, headerName = "X-Webhook-Secret") => fetch(origin, { method: "POST", headers: {
    "Content-Type": "application/json", ...(auth === undefined ? {} : { [headerName]: auth }),
  }, body });
  try {
    for (const path of ["/ws", "/fleet/admit", "/lease/claim", "/corpus/write", "/config"]) {
      const response = await fetch(`http://127.0.0.1:${listener.port}${path}`, { method: "POST", body: "{}" });
      assert.equal(response.status, 404);
      assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
    }
    const preflight = await fetch(origin, { method: "OPTIONS", headers: {
      Origin: "https://browser.example.test", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type",
    } });
    assert.equal(preflight.status, 401); assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), null);
    assert.equal((await send(JSON.stringify(event()), `Bearer ${settings.sources.email.reveal()}`, "Authorization")).status, 401);
    assert.equal((await send("{bad")).status, 401);
    assert.equal((await send(JSON.stringify(event()), "Bearer wrong")).status, 401);
    assert.equal(store.usage().entries, 0); assert.equal(wakes, 0);
    const header = settings.sources.email.reveal();
    assert.equal((await send("{bad", header)).status, 400);
    assert.equal((await send("{}", header)).status, 400);
    assert.equal((await send(JSON.stringify(event({ source: "slack" })), header)).status, 400);
    assert.equal((await send("x".repeat(limits.bodyBytes + 1), header)).status, 413);
    assert.equal(store.usage().entries, 0); assert.equal(wakes, 0);
    assert.equal((await send(JSON.stringify(capturedInboxZeroWebhookPayload), header)).status, 202);
    assert.equal((await send(JSON.stringify(capturedInboxZeroWebhookPayload), header)).status, 409);
    const slackOrigin = `http://127.0.0.1:${listener.port}/webhooks/slack`;
    const slackSecret = settings.sources.slack;
    assert.ok(slackSecret);
    assert.equal((await fetch(slackOrigin, { method: "POST", headers: {
      "Content-Type": "application/json", "X-Webhook-Secret": slackSecret.reveal(),
    }, body: JSON.stringify(event({ source: "slack" })) })).status, 401);
    assert.equal((await fetch(slackOrigin, { method: "POST", headers: {
      "Content-Type": "application/json", Authorization: `Bearer ${slackSecret.reveal()}`,
    }, body: JSON.stringify(event({ source: "slack" })) })).status, 202);
    assert.equal(store.usage().entries, 2); assert.equal(wakes, 2);
    const text = JSON.stringify(logs);
    for (const privateText of [event().body, event().title, capturedInboxZeroWebhookPayload.email.subject, settings.sources.email.reveal(), "{bad"]) assert.ok(!text.includes(privateText));
  } finally { await listener.close(); store.close(); }
}));

void test("real listener adapts an Inbox Zero webhook and queues its sender over the subject", { timeout: NOTIFICATION_TEST_HANG_CEILING }, async () => sandbox(async (root) => {
  const settings = config(root);
  const store = new NotificationStore(join(root, "queue.db"));
  const logs: NotificationLog[] = [];
  let wakes = 0;
  const listener = await startNotificationListener({ config: settings, store, log: (entry) => { logs.push(entry); }, wake: () => { wakes += 1; }, now: () => 1000 });
  const url = `http://127.0.0.1:${listener.port}/webhooks/email`;
  try {
    const response = await fetch(url, { method: "POST", headers: {
      "Content-Type": "application/json", "X-Webhook-Secret": settings.sources.email.reveal(),
    }, body: JSON.stringify(capturedInboxZeroWebhookPayload) });
    assert.equal(response.status, 202);
    assert.equal(store.usage().entries, 1);
    assert.equal(wakes, 1);
    assert.equal(logs.at(-1)?.decision, "dm");
    const queued = store.due(1000, new Set<string>());
    assert.equal(queued.length, 1);
    assert.deepEqual(queued[0]?.payload, {
      title: "Alex Example",
      message: capturedInboxZeroWebhookPayload.email.subject,
    });
  } finally { await listener.close(); store.close(); }
}));

void test("real listener refuses a missing Inbox Zero message ID with a named metadata reason", { timeout: NOTIFICATION_TEST_HANG_CEILING }, async () => sandbox(async (root) => {
  const settings = config(root);
  const store = new NotificationStore(join(root, "queue.db"));
  const logPath = join(root, "notifications.log");
  const writeLog = createNotificationLog(logPath);
  const logs: NotificationLog[] = [];
  let wakes = 0;
  const listener = await startNotificationListener({
    config: settings,
    store,
    log: (entry) => { logs.push(entry); writeLog(entry); },
    wake: () => { wakes += 1; },
  });
  const payload = structuredClone(capturedInboxZeroWebhookPayload);
  Reflect.deleteProperty(payload.email, "messageId");
  try {
    const response = await fetch(`http://127.0.0.1:${listener.port}/webhooks/email`, { method: "POST", headers: {
      "Content-Type": "application/json", "X-Webhook-Secret": settings.sources.email.reveal(),
    }, body: JSON.stringify(payload) });
    assert.equal(response.status, 400);
    assert.deepEqual(logs.at(-1), {
      source: "email", decision: "invalid-event", reason: "missing-message-id", attempt: 0, status: 400,
    });
    const persistedLog = (await readFile(logPath, "utf8")).trim();
    assert.deepEqual(JSON.parse(persistedLog), {
      source: "email", decision: "invalid-event", reason: "missing-message-id", attempt: 0, status: 400,
    });
    for (const privateText of [
      capturedInboxZeroWebhookPayload.email.subject,
      capturedInboxZeroWebhookPayload.email.from,
      capturedInboxZeroWebhookPayload.email.messageId,
    ]) assert.ok(!persistedLog.includes(privateText));
    assert.equal(store.usage().entries, 0);
    assert.equal(wakes, 0);
  } finally { await listener.close(); store.close(); }
}));

void test("email webhook refuses duplicate and empty secret headers before reading the body", { timeout: NOTIFICATION_TEST_HANG_CEILING }, async (context) => sandbox(async (root) => {
  const baseSettings = config(root);
  const emailSecret = "email-secret, split";
  const settings = { ...baseSettings, sources: { ...baseSettings.sources, email: new SecretValue(emailSecret) } };
  const store = new NotificationStore(join(root, "queue.db"));
  const logs: NotificationLog[] = [];
  const listener = await startNotificationListener({ config: settings, store, log: (entry) => { logs.push(entry); }, wake: () => undefined });
  const sendRaw = async (secretHeaders: string): Promise<string> => {
    const socket = connect(listener.port, "127.0.0.1");
    socket.on("error", () => undefined);
    try {
      await once(socket, "connect", { signal: context.signal });
      const firstResponseData = readSocketData(socket, context.signal);
      socket.write(`POST /webhooks/email HTTP/1.1\r\nHost: localhost\r\n${secretHeaders}Content-Type: application/json\r\nContent-Length: 100\r\n\r\n`);
      let response = (await firstResponseData).toString();
      while (!response.includes("\r\n\r\n")) response += (await readSocketData(socket, context.signal)).toString();
      return response;
    } finally { socket.destroy(); }
  };
  try {
    const duplicateResponse = await sendRaw("X-Webhook-Secret: email-secret\r\nX-Webhook-Secret: split\r\n");
    const emptyResponse = await sendRaw("X-Webhook-Secret:\r\n");
    assert.match(duplicateResponse, /^HTTP\/1\.1 401/u);
    assert.match(emptyResponse, /^HTTP\/1\.1 401/u);
    assert.deepEqual(logs, [
      { source: "email", decision: "unauthorized", attempt: 0, status: 401 },
      { source: "email", decision: "unauthorized", attempt: 0, status: 401 },
    ]);
    assert.equal(store.usage().entries, 0);
  } finally { await listener.close(); store.close(); }
}));

function readSocketData(socket: Socket, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const onData = (chunk: Buffer): void => { cleanup(); resolve(chunk); };
    const onError = (error: Error): void => { cleanup(); reject(error); };
    const onAbort = (): void => { cleanup(); reject(new Error("socket data wait aborted")); };
    const cleanup = (): void => {
      socket.off("data", onData);
      socket.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    socket.once("data", onData);
    socket.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

void test("chunked oversized body is a client error and a mid-request disconnect creates no queue entry", { timeout: NOTIFICATION_TEST_HANG_CEILING }, async (context) => sandbox(async (root) => {
  const settings = config(root);
  const store = new NotificationStore(join(root, "queue.db"));
  const listener = await startNotificationListener({ config: settings, store, log: () => undefined, wake: () => undefined });
  try {
    const socket = connect(listener.port, "127.0.0.1");
    socket.on("error", () => undefined);
    await once(socket, "connect", { signal: context.signal });
    socket.write(`POST /webhooks/email HTTP/1.1\r\nHost: localhost\r\nX-Webhook-Secret: ${settings.sources.email.reveal()}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n${(limits.bodyBytes + 1).toString(16)}\r\n${"x".repeat(limits.bodyBytes + 1)}\r\n0\r\n\r\n`);
    let response = "";
    socket.on("data", (bytes: Buffer) => { response += bytes.toString(); });
    await once(socket, "close", { signal: context.signal });
    assert.match(response, /^HTTP\/1.1 413/u);
    const disconnected = connect(listener.port, "127.0.0.1");
    disconnected.on("error", () => undefined);
    await once(disconnected, "connect", { signal: context.signal });
    disconnected.write(`POST /webhooks/email HTTP/1.1\r\nHost: localhost\r\nX-Webhook-Secret: ${settings.sources.email.reveal()}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`);
    disconnected.destroy();
    await once(disconnected, "close", { signal: context.signal });
    const positive = await fetch(`http://127.0.0.1:${listener.port}/webhooks/email`, { method: "POST",
      headers: { "X-Webhook-Secret": settings.sources.email.reveal(), "Content-Type": "application/json" }, body: JSON.stringify(capturedInboxZeroWebhookPayload) });
    assert.equal(positive.status, 202); assert.equal(store.usage().entries, 1);
  } finally { await listener.close(); store.close(); }
}));

void test("metadata logs rotate within their bound and exclude arbitrary event text", async (context) => sandbox(async (root) => {
  const path = join(root, "notifications.log");
  const log = createNotificationLog(path);
  for (let index = 0; index < 20_000; index += 1) log({ source: "email", decision: "dm", attempt: 0, status: "queued" });
  assert.ok((await stat(path)).size <= limits.logBytes);
  assert.ok((await stat(`${path}.1`)).size <= limits.logBytes);
  const line = (await readFile(path, "utf8")).split("\n")[0]!;
  assert.deepEqual(JSON.parse(line), { source: "email", decision: "dm", attempt: 0, status: "queued" });
  await assertOwnerOnlyMode(context, path);
}));

void test("a worker owns one singleton even when a second config changes ports and state roots", async () => sandbox(async (root) => {
  const lockPath = join(root, "singleton.db");
  const first = await startNotificationWorker(config(join(root, "first")), { lockPath, publish: () => Promise.resolve({ accepted: true, status: 200 }) });
  try {
    await assert.rejects(startNotificationWorker(config(join(root, "second")), { lockPath }), /notification-already-running/u);
  } finally { await first.close(); }
  const next = await startNotificationWorker(config(join(root, "second")), { lockPath });
  await next.close();
}));
