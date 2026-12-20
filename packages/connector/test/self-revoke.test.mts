import assert from "node:assert/strict";
import { mkdtemp, lstat, rm, realpath } from "node:fs/promises";
import { createHmac, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { once } from "node:events";
import test from "node:test";
import fc from "fast-check";
import { SELF_REVOKE_DEADLINE_MS, SELF_REVOKE_RECOVERY_MS, SELF_REVOKE_WAIT_MS, parseSelfRevokeLocalRequest } from "@cairn/contract/fleet";
import { resolveSelfRevokeSocketPath } from "@cairn/contract/config";
import { SelfRevokeRequester, startSelfRevokeListener } from "../src/self-revoke.ts";
import { ManualTimer } from "./support/manual-timer.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

for (const [kind, elapsed, expected] of [
  ["committed", SELF_REVOKE_DEADLINE_MS, "committed"], ["committed", SELF_REVOKE_WAIT_MS, "unconfirmed"],
  ["refused", SELF_REVOKE_DEADLINE_MS, "unconfirmed"],
] as const) void test(`connector settles a ${kind} reply at ${elapsed} ms as ${expected}`, async () => {
  let now = 0;
  const link = { sendChecked: () => true };
  const requester = new SelfRevokeRequester(() => link, new ManualTimer(), () => now);
  const answer = requester.request({ requestId: "late", deadline: SELF_REVOKE_DEADLINE_MS });
  now = elapsed;
  requester.reply({ type: "connector.revoke.self.reply", requestId: "late",
    result: kind === "committed" ? { kind, generation: 2 } : { kind, reason: "lock-busy" } }, link);
  assert.equal((await answer).result.kind, expected);
});

void test("self-revoke confirms only the matching reply on the captured link", async () => {
  const timer = new ManualTimer();
  const sent: unknown[] = [];
  const link = { sendChecked: (text: string) => { sent.push(JSON.parse(text)); return true; } };
  const now = 100;
  const budgetMs = SELF_REVOKE_DEADLINE_MS - 7;
  const requester = new SelfRevokeRequester(() => link, timer, () => now);
  const request = { requestId: "first", deadline: now + budgetMs };
  const answer = requester.request(request);
  assert.deepEqual(await requester.request({ ...request, requestId: "second" }), {
    type: "connector.revoke.self.reply", requestId: "second", result: { kind: "refused", reason: "duplicate-request" }, source: "local",
  });
  requester.reply({ type: "connector.revoke.self.reply", requestId: "wrong", result: { kind: "committed", generation: 2 } }, link);
  requester.reply({ type: "connector.revoke.self.reply", requestId: "first", result: { kind: "committed", generation: 2 } }, { sendChecked: () => true });
  assert.equal(timer.countDelay(budgetMs + SELF_REVOKE_RECOVERY_MS), 1);
  requester.reply({ type: "connector.revoke.self.reply", requestId: "first", result: { kind: "committed", generation: 2 } }, link);
  assert.equal((await answer).result.kind, "committed");
  assert.deepEqual(sent, [{ type: "connector.revoke.self", requestId: request.requestId, budgetMs }]);
  assert.equal(timer.countDelay(budgetMs + SELF_REVOKE_RECOVERY_MS), 0);
});

void test("receipt recovery requires the pending ID, remaining time and a lost link", async () => {
  for (const cause of ["wrong ID", "expired", "live link"]) {
    const timer = new ManualTimer();
    let now = 0;
    const link = { sendChecked: () => true };
    const requester = new SelfRevokeRequester(() => link, timer, () => now);
    const answer = requester.request({ requestId: "pending", deadline: SELF_REVOKE_DEADLINE_MS });
    if (cause !== "live link") requester.linkGone(link);
    if (cause === "expired") now = SELF_REVOKE_WAIT_MS;
    requester.receipt({
      type: "connector.revoke.self.reply", requestId: cause === "wrong ID" ? "other" : "pending",
      result: { kind: "committed", generation: 2 },
    });
    if (timer.countDelay(SELF_REVOKE_WAIT_MS) > 0) timer.runNext();
    assert.deepEqual((await answer).result, { kind: "unconfirmed" }, cause);
  }
});

for (const outcome of ["lost-after-commit", "timeout", "send-failed", "disconnected"] as const) void test(`self-revoke ${outcome} is unconfirmed without retry`, async () => {
  const timer = new ManualTimer();
  let sends = 0;
  const link = { sendChecked: () => { sends += 1; return outcome !== "send-failed"; } };
  const requester = new SelfRevokeRequester(() => outcome === "disconnected" ? undefined : link, timer, () => 250);
  const answer = requester.request({ requestId: "first", deadline: SELF_REVOKE_DEADLINE_MS });
  if (outcome === "lost-after-commit") requester.linkGone(link);
  if (outcome === "timeout" || outcome === "lost-after-commit") {
    assert.equal(timer.countDelay(SELF_REVOKE_WAIT_MS - 250), 1);
    timer.runNext();
  }
  assert.equal((await answer).result.kind, "unconfirmed");
  requester.reply({ type: "connector.revoke.self.reply", requestId: "first", result: { kind: "committed", generation: 2 } }, link);
  assert.equal(sends, outcome === "disconnected" ? 0 : 1);
});

void test("local revoke rejects empty, malformed, foreign-target and expired requests", () => {
  for (const text of ["", "{", "null", "{}", JSON.stringify({ requestId: "", deadline: 20 }),
    JSON.stringify({ requestId: "id", deadline: 0 }), JSON.stringify({ requestId: "id", deadline: SELF_REVOKE_DEADLINE_MS + 1 }),
    JSON.stringify({ requestId: "id", deadline: 20, nodeId: "other" })]) assert.throws(() => parseSelfRevokeLocalRequest(text, 0));
  assert.deepEqual(parseSelfRevokeLocalRequest('{"requestId":"id","deadline":20}', 0), { requestId: "id", deadline: 20 });
  assert.notEqual(resolveSelfRevokeSocketPath("/scratch", "win32"), resolveSelfRevokeSocketPath("/other", "win32"));
});

void test("local deadline parsing preserves every valid request without extending its budget", () => {
  fc.assert(fc.property(fc.uuid(), fc.integer({ min: 1, max: SELF_REVOKE_DEADLINE_MS }), (requestId, remaining) => {
    const request = { requestId, deadline: 100 + remaining };
    assert.deepEqual(parseSelfRevokeLocalRequest(JSON.stringify(request), 100), request);
    assert.throws(() => parseSelfRevokeLocalRequest(JSON.stringify(request), request.deadline));
  }));
});

void test("owner-only local socket flushes its reply during shutdown", async (context) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "revoke-"));
  const path = resolveSelfRevokeSocketPath(root);
  let closing: Promise<void> | undefined;
  const secret = randomBytes(32).toString("hex");
  const listener = await startSelfRevokeListener(path, secret, (request) => {
    closing = listener.close();
    return Promise.resolve({ type: "connector.revoke.self.reply", requestId: request.requestId, result: { kind: "committed", generation: 2 }, source: "host" });
  });
  try {
    await context.test("the socket and directory expose owner-only POSIX modes", {
      skip: process.platform === "win32" ? "Named pipes do not expose POSIX socket modes" : false,
    }, async () => {
      assert.equal((await lstat(root)).mode & 0o777, 0o700);
      assert.equal((await lstat(path)).mode & 0o777, 0o600);
    });
    const socket = connect(path);
    let reply = "";
    socket.on("data", (data) => { reply += String(data); });
    const ended = once(socket, "end");
    await once(socket, "connect");
    socket.end(`${JSON.stringify({ requestId: "id", deadline: Date.now() + SELF_REVOKE_DEADLINE_MS })}\n`);
    await ended;
    await closing;
    const parsed = JSON.parse(reply) as { result: { kind: string }; proof: string };
    assert.equal(parsed.result.kind, "committed");
    const expected = createHmac("sha256", secret).update(JSON.stringify(["cairn.member-self-revoke.reply.v1", "id", "host", ["committed", 2]])).digest("hex");
    assert.ok(parsed.proof === expected, "connector reply proof must verify");
  } finally { await (closing ?? listener.close()); await rm(root, { recursive: true, force: true }); }
});

void test("local listener rejects invalid frames and accepts a newline without EOF", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "revoke-"));
  const path = resolveSelfRevokeSocketPath(root);
  let calls = 0;
  const secret = randomBytes(32).toString("hex");
  const holder = { pid: 4217, command: "cairn admit", acquiredAt: "2026-11-20T18:35:05.000Z" };
  const result = { kind: "refused", reason: "lock-busy", holder } as const;
  const listener = await startSelfRevokeListener(path, secret, (request) => {
    calls++;
    return Promise.resolve({ type: "connector.revoke.self.reply", requestId: request.requestId, result, source: "host" });
  });
  try {
    for (const frame of ["\n", "{\n", "x".repeat(1025),
      `${JSON.stringify({ requestId: "expired", deadline: Date.now() - 1 })}\n`,
      `${JSON.stringify({ requestId: "multiple", deadline: Date.now() + SELF_REVOKE_DEADLINE_MS })}\n{}\n`]) {
      const socket = connect(path);
      socket.on("error", () => undefined);
      const closed = once(socket, "close");
      await once(socket, "connect");
      socket.write(frame);
      await closed;
      assert.equal(calls, 0);
    }
    const socket = connect(path);
    try {
      const reply = once(socket, "data");
      await once(socket, "connect");
      socket.write(`${JSON.stringify({ requestId: "reset", deadline: Date.now() + SELF_REVOKE_DEADLINE_MS })}\n`);
      const fields = ["refused", "lock-busy"];
      const proof = (values: readonly (string | number)[]) => createHmac("sha256", secret)
        .update(JSON.stringify(["cairn.member-self-revoke.reply.v1", "reset", "host", values])).digest("hex");
      assert.deepEqual(JSON.parse(String((await reply)[0])), {
        type: "connector.revoke.self.reply", requestId: "reset", result, source: "host",
        proof: proof(fields), holderProof: proof([...fields, holder.pid, holder.command, holder.acquiredAt]),
      });
      assert.equal(calls, 1);
    } finally { socket.destroy(); }
  } finally { await listener.close(); await rm(root, { recursive: true, force: true }); }
});

for (const elapsed of [32_000, SELF_REVOKE_WAIT_MS]) void test(`a full-duplex local request at ${elapsed} ms respects the recovery ceiling`, { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const root = await mkdtemp(join(await realpath(tmpdir()), "revoke-"));
  const path = resolveSelfRevokeSocketPath(root);
  const received = Promise.withResolvers<void>();
  const reply = { type: "connector.revoke.self.reply", requestId: "pending", result: { kind: "committed", generation: 2 }, source: "host" } as const;
  const answer = Promise.withResolvers<typeof reply>();
  const secret = randomBytes(32).toString("hex");
  const listener = await startSelfRevokeListener(path, secret, () => {
    received.resolve();
    return answer.promise;
  });
  const socket = connect(path);
  try {
    await once(socket, "connect");
    socket.write(`${JSON.stringify({ requestId: reply.requestId, deadline: Date.now() + SELF_REVOKE_DEADLINE_MS })}\n`);
    await received.promise;
    const closed = once(socket, "close").then(() => undefined);
    const data = once(socket, "data").then(([bytes]) => String(bytes));
    context.mock.timers.tick(elapsed);
    if (elapsed < SELF_REVOKE_WAIT_MS) answer.resolve(reply);
    const output = await Promise.race([closed, data]);
    if (elapsed === SELF_REVOKE_WAIT_MS) assert.equal(output, undefined);
    else {
      const proof = createHmac("sha256", secret).update(JSON.stringify(["cairn.member-self-revoke.reply.v1", "pending", "host", ["committed", 2]])).digest("hex");
      assert.deepEqual(output === undefined ? undefined : JSON.parse(output), { ...reply, proof });
    }
  } finally { socket.destroy(); await listener.close(); await rm(root, { recursive: true, force: true }); }
});
