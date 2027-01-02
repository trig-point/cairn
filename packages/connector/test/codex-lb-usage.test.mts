import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { test, type TestContext } from "node:test";
import { parseProviderUsageUpdate } from "@cairn/contract/fleet";
import { CODEX_LB_ROUTES, createCodexLbUsageReader } from "../src/uplink/codex-lb-usage.ts";

const signal = new AbortController().signal;
const observedAt = "2026-12-23T06:00:00.000Z";
const password = "sentinel-password";
const cookie = 'codex_lb_dashboard_session="sentinel-cookie"';
const unavailableWindow = { status: "unavailable" };
const failure = (reason: string) => ({ provider: "codex", version: 2, status: "unavailable", reason });
const empty = { provider: "codex", version: 2, status: "available", observedAt, accounts: [] };
const guest = { authenticated: true, role: "guest" };

type Reply = { status?: number; body?: unknown; headers?: Record<string, string | string[]> } | "stall";

/** A codex-lb on loopback, a password file held in memory and a clock the test steps. */
async function codexLb(context: TestContext) {
  const gateway = {
    requests: [] as string[],
    login: { body: guest, headers: { "set-cookie": [`${cookie}; HttpOnly; Path=/`] } } as Reply,
    accounts: [] as Reply[],
    inventory: { body: { accounts: [] } } as Reply,
    file: { text: JSON.stringify({ password }), identity: "first", present: true },
    elapsed: 0,
  };
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    request.on("end", () => {
      gateway.requests.push([request.method, request.url, request.headers.cookie ?? body].join(" "));
      const reply = request.method === "POST" ? gateway.login : gateway.accounts.shift() ?? gateway.inventory;
      if (reply === "stall") return;
      response.writeHead(reply.status ?? 200, reply.headers);
      response.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {}));
    });
  });
  context.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const state = await mkdtemp(join(tmpdir(), "cairn-codex-reset-id-"));
  context.after(() => rm(state, { recursive: true, force: true }));
  const open = createCodexLbUsageReader({
    resetAccountKeyPath: join(state, "codex-limits.account-key"),
    now: () => gateway.elapsed, wallClock: () => Date.parse(observedAt),
    readKey: () => Promise.resolve(gateway.file.present
      ? { kind: "read", key: gateway.file.text, identity: gateway.file.identity }
      : { kind: "unusable", reason: "gateway-key-missing" }),
  });
  const source = { port: address.port, guestPasswordPath: "configured-file" };
  const poll = async (pollSignal: AbortSignal = signal) => {
    const witness = await open(source, pollSignal);
    const update = await witness?.read(pollSignal);
    if (update !== undefined) assert.deepEqual(parseProviderUsageUpdate(update), update);
    return update;
  };
  const sent = () => gateway.requests.splice(0).map((line) => line.startsWith("POST") ? "login" : "accounts");
  return { gateway, server, source, open, poll, sent };
}

void test("two polls share one guest login and publish only windows and safe aliases", async (context) => {
  const { gateway, poll } = await codexLb(context);
  const usage = { primaryRemainingPercent: 75, secondaryRemainingPercent: 0, monthlyRemainingPercent: null };
  const account = {
    accountId: "sentinel-id", email: "se*****@sentinel.invalid", displayName: "Shown name", status: "active",
    resetAtPrimary: "2026-12-23T07:00:00Z", windowMinutesPrimary: 300,
    resetAtSecondary: "2026-12-30T01:00:00.123456+01:00", windowMinutesSecondary: 10_080, usage,
  };
  gateway.inventory = { body: { accounts: [
    { ...account, alias: null },
    { ...account, alias: "Shown name", status: "rate_limited" },
    { ...account, alias: "Paused", status: "paused" },
    { ...account, alias: "se*****@sentinel.invalid", status: "quota_exceeded", resetAtPrimary: null, windowMinutesPrimary: 60 },
    { ...account, alias: "copy sentinel-id", usage: { ...usage, primaryRemainingPercent: 101 }, resetAtSecondary: "soon" },
    { ...account, alias: `copy ${password}`, usage: null },
    { ...account, alias: "copy sentinel-cookie", status: "deactivated" },
  ] } };
  const first = await poll();
  gateway.elapsed = 60_000;
  assert.deepEqual(await poll(), first);
  assert.deepEqual(gateway.requests, [
    `POST /api/dashboard-auth/guest/login ${JSON.stringify({ password })}`,
    `GET /api/accounts ${cookie}`, `GET /api/accounts ${cookie}`,
  ]);
  assert.ok(first?.status === "available");
  const window = (percentUsed: number, resetAt: string | null) => ({ status: "available", percentUsed, resetAt, measuredAt: first.observedAt });
  const fiveHour = window(25, "2026-12-23T07:00:00.000Z");
  const weekly = window(100, "2026-12-30T00:00:00.123Z");
  assert.deepEqual(first.accounts.map((row) => [row.displayLabel, row.fiveHour, row.weekly]), [
    ["Paused", unavailableWindow, unavailableWindow], ["Shown name", fiveHour, weekly],
    [null, fiveHour, weekly], [null, unavailableWindow, weekly], [null, unavailableWindow, unavailableWindow],
    [null, unavailableWindow, unavailableWindow], [null, unavailableWindow, unavailableWindow],
  ]);
  assert.match(first.accounts[1]?.resetAccountId ?? "", /^[a-f0-9]{64}$/u);
  assert.notEqual(first.accounts[1]?.resetAccountId, machineSecretHash(account.accountId));
  assert.doesNotMatch(JSON.stringify(first), /sentinel/u);
});

void test("a refused login cools down for longer each time and sends nothing meanwhile", async (context) => {
  const { gateway, poll, sent } = await codexLb(context);
  const accepted = gateway.login;
  const refusals: Reply[] = [{ status: 400 }, { body: { ...guest, role: "admin" } }, { status: 401 }, { status: 403 },
    { body: { ...guest, authenticated: false } }, { status: 400 }];
  for (const [index, refusal] of refusals.entries()) {
    const minutes = [1, 2, 4, 8, 15, 15][index] ?? 0;
    gateway.login = refusal;
    const startedAt = gateway.elapsed;
    assert.deepEqual(await poll(), failure("authentication-failed"));
    assert.deepEqual(sent(), ["login"]);
    gateway.elapsed = startedAt + minutes * 60_000 - 1_001;
    assert.deepEqual(await poll(), failure("authentication-failed"));
    assert.deepEqual(sent(), []);
    gateway.elapsed = startedAt + minutes * 60_000 - 1_000;
  }
  gateway.login = accepted;
  assert.deepEqual(await poll(), empty);
  gateway.login = { status: 429, headers: { "retry-after": "600" } };
  gateway.accounts = [{ status: 401 }];
  sent();
  const limitedAt = gateway.elapsed;
  assert.deepEqual(await poll(), failure("authentication-failed"));
  assert.deepEqual(sent(), ["accounts", "login"]);
  gateway.elapsed = limitedAt + 599_999;
  await poll();
  assert.deepEqual(sent(), []);
  gateway.login = accepted;
  gateway.elapsed = limitedAt + 600_000;
  assert.deepEqual(await poll(), empty);
  gateway.login = { status: 401 };
  gateway.accounts = [{ status: 401 }];
  await poll();
  gateway.login = accepted;
  gateway.elapsed += 59_000;
  assert.deepEqual(await poll(), empty, "a good read starts the ladder over");
});

void test("a refused account read gets one login and other failures keep the cookie", async (context) => {
  const { gateway, poll, sent } = await codexLb(context);
  const accepted = gateway.login;
  const logins: [Reply, string][] = [
    [{ body: guest }, "read-failed"], [{ body: "not json" }, "read-failed"], [{ status: 302 }, "read-failed"],
    [{ body: guest, headers: { "set-cookie": [cookie, cookie] } }, "read-failed"],
    [{ body: guest, headers: { "set-cookie": ['codex_lb_dashboard_session=""'] } }, "read-failed"],
  ];
  for (const [login, reason] of logins) {
    gateway.login = login;
    assert.deepEqual(await poll(), failure(reason));
    assert.deepEqual(sent(), ["login"]);
  }
  gateway.login = accepted;
  await poll();
  sent();
  for (const [reply, reason] of [
    [{ status: 429, headers: { "retry-after": "600" } }, "read-failed"], [{ status: 302 }, "read-failed"],
    [{ body: "not json" }, "invalid-inventory"], [{ body: {} }, "invalid-inventory"],
    [{ body: { accounts: [{ accountId: 1 }] } }, "invalid-inventory"],
    [{ body: { accounts: Array.from({ length: 257 }, () => ({ accountId: "id" })) } }, "too-large"],
    [{ body: " ".repeat(2 * 1024 * 1024 + 1) }, "too-large"],
  ] as const) {
    gateway.accounts = [reply];
    assert.deepEqual(await poll(), failure(reason));
    assert.deepEqual(sent(), ["accounts"]);
  }
  gateway.accounts = [{ status: 403 }];
  assert.deepEqual(await poll(), empty);
  assert.deepEqual(sent(), ["accounts", "login", "accounts"]);
  gateway.accounts = [{ status: 401 }, { status: 401 }];
  assert.deepEqual(await poll(), failure("authentication-failed"));
  assert.deepEqual(sent(), ["accounts", "login", "accounts"]);
  assert.deepEqual(await poll(), failure("authentication-failed"));
  assert.deepEqual(sent(), []);
});

void test("a changed or missing password file drops the session and any queued update", async (context) => {
  const { gateway, source, open, poll, sent } = await codexLb(context);
  const queued = await open(source, signal);
  assert.ok(queued);
  await queued.read(signal);
  gateway.file.identity = "replaced";
  assert.equal(await queued.isCurrent(signal), false);
  sent();
  await poll();
  assert.deepEqual(sent(), ["login", "accounts"]);
  for (const text of ["not-json", "[]", '{"password":""}', '{"password":"a","user":"b"}', undefined]) {
    gateway.file = { text: text ?? "", identity: "replaced", present: text !== undefined };
    assert.equal(await open(source, signal), undefined);
    assert.deepEqual(sent(), []);
    gateway.file = { text: JSON.stringify({ password }), identity: "replaced", present: true };
    await poll();
    assert.deepEqual(sent(), ["login", "accounts"]);
  }
  const accepted = gateway.login;
  gateway.login = { status: 401 };
  gateway.file.identity = "refused";
  await poll();
  gateway.login = accepted;
  gateway.file.identity = "same-password";
  sent();
  assert.deepEqual(await poll(), failure("authentication-failed"));
  assert.deepEqual(sent(), []);
  gateway.file.text = JSON.stringify({ password: "rotated-password" });
  assert.deepEqual(await poll(), empty);
  assert.deepEqual(sent(), ["login", "accounts"]);
});

void test("an abort, a timeout and transport diagnostics leave the session and cooldown alone", async (context) => {
  const { gateway, server, source, open, poll, sent } = await codexLb(context);
  const accepted = gateway.login;
  gateway.login = "stall";
  const witness = await open(source, signal);
  assert.ok(witness);
  const abort = new AbortController();
  const loginArrived = once(server, "request");
  const aborted = witness.read(abort.signal);
  await loginArrived;
  abort.abort();
  assert.deepEqual(await aborted, failure("read-failed"));

  context.mock.timers.enable({ apis: ["setTimeout"] });
  const retried = once(server, "request");
  const stalled = witness.read(signal);
  await retried;
  context.mock.timers.tick(10_000);
  assert.deepEqual(await stalled, failure("read-failed"));
  context.mock.timers.reset();

  gateway.login = accepted;
  assert.deepEqual(await poll(), empty);
  sent();
  const previous = process.env.NODE_DEBUG;
  process.env.NODE_DEBUG = "http";
  context.after(() => {
    if (previous === undefined) delete process.env.NODE_DEBUG;
    else process.env.NODE_DEBUG = previous;
  });
  assert.deepEqual(await poll(), failure("read-failed"));
  assert.deepEqual(sent(), []);
});

void test("names the state of each codex-lb account", async (context) => {
  const { gateway, poll } = await codexLb(context);
  const table: [unknown, string][] = [
    ["active", "active"], ["rate_limited", "active"], ["quota_exceeded", "active"],
    ["reauth_required", "sign-in-required"], ["deactivated", "refused"], ["paused", "off"],
    ["constructor", "unknown"], ["", "unknown"], [undefined, "unknown"],
  ];
  gateway.inventory = { body: { accounts: table.map(([status], index) => ({ accountId: "id", alias: `row ${index}`, status })) } };
  const reading = await poll();
  assert.ok(reading?.status === "available");
  assert.deepEqual(new Map(reading.accounts.map((account) => [account.displayLabel, account.accountState])),
    new Map(table.map(([, state], index) => [`row ${index}`, state])));
});

void test("the codex-lb route table holds exactly the six routes Cairn calls", () => {
  assert.deepEqual(CODEX_LB_ROUTES, {
    guestLogin: "/api/dashboard-auth/guest/login",
    passwordLogin: "/api/dashboard-auth/password/login",
    accounts: "/api/accounts",
    session: "/api/dashboard-auth/session",
    signInStart: "/api/oauth/start",
    signInStatus: "/api/oauth/status",
  });
});

void test("reads Codex plan type on every poll so upgrades show and unknown plans never leak", async (context) => {
  const { gateway, poll } = await codexLb(context);
  gateway.inventory = { body: { accounts: [
    { accountId: "a", alias: "First", status: "active", planType: "promax" },
    { accountId: "b", alias: "Second", status: "active", plan_type: "prolite" },
    { accountId: "c", alias: "Third", status: "active", planType: "sentinel-secret-plan" },
  ] } };
  const first = await poll();
  assert.ok(first?.status === "available");
  assert.deepEqual(first.accounts.map((row) => [row.displayLabel, row.plan]), [
    ["First", { kind: "priced", id: "codex-promax", name: "Pro Max", monthlyDollars: 500 }],
    ["Second", { kind: "priced", id: "codex-prolite", name: "Pro Lite", monthlyDollars: 100 }],
    ["Third", { kind: "unknown" }],
  ]);
  assert.doesNotMatch(JSON.stringify(first), /sentinel-secret-plan/u);
  gateway.inventory = { body: { accounts: [{ accountId: "b", alias: "Second", status: "active", planType: "promax" }] } };
  gateway.elapsed = 60_000;
  const second = await poll();
  assert.ok(second?.status === "available");
  assert.deepEqual(second.accounts[0]?.plan, { kind: "priced", id: "codex-promax", name: "Pro Max", monthlyDollars: 500 });
});
