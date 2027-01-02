import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import fc from "fast-check";
import type { ProviderAccountsResult } from "@cairn/contract";
import { USAGE_REQUEST_DEADLINE_MS } from "@cairn/contract";
import { parseProviderUsageEnvelope, PROVIDER_USAGE_FRAME, type ProviderUsageEcho, type UsageProvider } from "@cairn/contract/fleet";
import { createGeminiUsage } from "../src/connector-uplink/gemini-usage.ts";
import { ProviderUsageReadings } from "../src/connector-uplink/provider-usage.ts";
import { createGatewayAccountRefusal } from "../src/gateway-accounts.ts";
import { privateTempDirectory } from "./private-file-fixtures.mts";
import { balancerMachines } from "../src/balancer-machines.ts";

const observedAt = "2026-11-22T09:20:00.000Z";
const owner = { id: "first", nodeId: "owner", credentialGeneration: 1 };
const other = { ...owner, id: "other", nodeId: "other" };
const empty = (provider: UsageProvider) => ({ version: 2, provider, status: "available", observedAt, accounts: [] });

function fixture() {
  const clock = { wallMs: Date.parse(observedAt), monotonicMs: 0 };
  const settings = { nodeId: owner.nodeId, generation: 1, codex: false, mode: "managed" as "managed" | "explicit" };
  const usage = new ProviderUsageReadings({ clock: () => clock, admittedGeneration: () => settings.generation,
    sourceFor: provider => provider === "claude" || settings.codex ? { nodeId: settings.nodeId, mode: settings.mode } : undefined });
  usage.controlOpened(owner);
  const echo = (pollNonce: string, leg = owner, sent = true) => {
    let result: ProviderUsageEcho | undefined;
    usage.heartbeat(leg, pollNonce, { version: 2, ports: { claude: 1234, codex: 2345 } }, reply => { result = reply; return sent; });
    return result?.grants;
  };
  const receive = (provider: UsageProvider, generation: number, revision: number, pollNonce: string, body: unknown, leg = owner) => {
    const envelope = parseProviderUsageEnvelope(JSON.stringify({ type: PROVIDER_USAGE_FRAME, provider, generation, revision, pollNonce, body }));
    if (envelope !== undefined) usage.receive(leg, envelope);
  };
  return { usage, clock, settings, echo, receive, read: () => usage.read().providers };
}

void test("only the live provider grant can replace or withdraw its reading", () => {
  const { usage, settings, echo, receive, read } = fixture();
  assert.deepEqual(read().codex, { status: "unconfigured" });
  settings.codex = true;
  usage.controlOpened(other);
  const { claude, codex } = echo("1")!;
  receive("claude", claude!.generation, 1, "1", JSON.stringify(empty("claude")));
  receive("codex", codex!.generation, 1, "1", JSON.stringify(empty("codex")));
  assert.deepEqual(read().claude, { status: "fresh", observedAt, accounts: [] });
  echo("2");
  receive("claude", claude!.generation, 2, "2", "", other);
  receive("claude", claude!.generation, 1, "2", "");
  assert.equal(read().claude.status, "fresh");
  receive("claude", claude!.generation, 2, "2", "");
  assert.deepEqual(read().claude, { status: "unavailable", reason: "invalid-update", lastObservedAt: observedAt });
  assert.equal(read().codex.status, "fresh");
  assert.equal(echo("3")!.claude?.receivedRevision, 1);
  receive("codex", codex!.generation, 2, "3", JSON.stringify({
    version: 2, provider: "codex", status: "unavailable", reason: "read-failed",
  }));
  assert.deepEqual(read().codex, { status: "unavailable", reason: "read-failed", lastObservedAt: observedAt });
  const replacement = { ...owner, id: "replacement" };
  usage.controlOpened(replacement);
  const next = echo("1", replacement)!.codex!;
  receive("codex", codex!.generation, 1, "1", JSON.stringify(empty("codex")), replacement);
  assert.deepEqual(read().codex, { status: "unavailable", reason: "waiting-for-observation", lastObservedAt: observedAt });
  receive("codex", next.generation, 1, "1", JSON.stringify(empty("codex")), replacement);
  settings.generation = 2;
  assert.deepEqual(read().codex, { status: "unavailable", reason: "revoked", lastObservedAt: observedAt });
  settings.nodeId = "different-owner";
  assert.deepEqual(read().codex, { status: "unavailable", reason: "disconnected", lastObservedAt: null });
});

void test("only a retained unused nonce from a sent echo authorizes an update", () => {
  const { echo, receive, read } = fixture();
  const grant = echo("1", owner, false)!.claude!.generation;
  const update = JSON.stringify(empty("claude"));
  receive("claude", grant, 1, "1", update);
  assert.equal(read().claude.status, "unavailable");
  for (const nonce of ["2", "3", "4", "5", "9007199254740992", "9007199254740993"]) echo(nonce);
  receive("claude", grant, 2, "2", update);
  assert.equal(read().claude.status, "unavailable");
  receive("claude", grant, 3, "9007199254740992", update);
  assert.equal(read().claude.status, "fresh");
  receive("claude", grant, 4, "9007199254740992", update);
  assert.equal(read().claude.status, "unavailable");
  receive("claude", grant, 5, "9007199254740993", update);
  assert.equal(read().claude.status, "fresh");
  receive("claude", grant, 6, "0", update);
  assert.equal(read().claude.status, "unavailable");
});

void test("provider deadlines stay bound to their echo while each window expires at its cutoff", () => {
  fc.assert(fc.property(fc.integer({ min: 0, max: 360_000 }), delay => {
    const { clock, echo, receive, read } = fixture();
    const grant = echo("1")!.claude!.generation;
    const iso = (offset: number) => new Date(Date.parse(observedAt) + offset).toISOString();
    const window = { status: "available", percentUsed: 10, measuredAt: null, resetAt: iso(10) };
    const account = { displayLabel: null, provider: "claude", observedAt, accountState: "active", fiveHour: window,
      weekly: { ...window, resetAt: null, measuredAt: iso(20 - 900_000) } };
    const body = JSON.stringify({ ...empty("claude"), accounts: [account] });
    clock.monotonicMs = delay;
    clock.wallMs += delay;
    receive("claude", grant, 1, "1", body);
    clock.wallMs -= 10_000;
    const view = read().claude;
    if (delay < 180_000) {
      assert.equal(view.status, "fresh");
      assert.equal(view.accounts[0]?.fiveHour.status === "available" && view.accounts[0].fiveHour.stale, delay >= 10);
      assert.equal(view.accounts[0]?.weekly.status === "available" && view.accounts[0].weekly.stale, delay >= 20);
    }
    clock.monotonicMs = Math.max(delay, 180_000);
    assert.deepEqual(read().claude, { status: "unavailable", reason: "stale", lastObservedAt: delay < 180_000 ? observedAt : null });
    clock.wallMs = Date.parse(observedAt);
    echo("2");
    receive("claude", grant, 2, "2", body);
    const corrected = read().claude;
    assert.deepEqual(corrected.status === "fresh" && corrected.accounts[0]?.fiveHour, { ...window, stale: false });
  }), { examples: [[0], [9], [10], [19], [20], [179_999], [180_000]] });
});

void test("a signed-out account keeps its state while its windows age", () => {
  const { clock, echo, receive, read } = fixture();
  const grant = echo("1")!.claude!.generation;
  const window = { status: "available", percentUsed: 10, measuredAt: null,
    resetAt: new Date(Date.parse(observedAt) + 10).toISOString() };
  const account = { displayLabel: null, provider: "claude", observedAt, accountState: "sign-in-required",
    fiveHour: window, weekly: window };
  receive("claude", grant, 1, "1", JSON.stringify({ ...empty("claude"), accounts: [account] }));
  for (const [delay, stale] of [[0, false], [10, true]] as const) {
    clock.monotonicMs = delay;
    clock.wallMs = Date.parse(observedAt) + delay;
    const view = read().claude;
    assert.ok(view.status === "fresh");
    assert.deepEqual([view.accounts[0]?.accountState, view.accounts[0]?.fiveHour], ["sign-in-required", { ...window, stale }]);
  }
});

const NO_CLAUDE = "No Claude account on the gateway. Add one in Settings.";
const gatewayRoute = { route: "configured", label: "model gateway" } as const;

void test("only a fresh empty list from the gateway the start would take refuses it", () => {
  const { usage, clock, settings, echo, receive } = fixture();
  let route: { route: "none" } | { route: "configured"; label: string } = gatewayRoute;
  let gateway = owner.nodeId;
  const refusal = createGatewayAccountRefusal({ launchRoutesFor: () => ({ claude: route, codex: gatewayRoute }),
    hasNoAccount: provider => usage.hasNoAccount(provider, gateway) });
  assert.equal(refusal("target", "claude"), undefined, "nothing read yet");
  assert.equal(refusal("target", "codex"), undefined, "no usage source is configured");
  const grant = echo("1")!.claude!.generation;
  receive("claude", grant, 1, "1", JSON.stringify(empty("claude")));
  assert.equal(refusal("target", "claude"), NO_CLAUDE);
  route = { route: "none" };
  assert.equal(refusal("target", "claude"), undefined, "own login");
  route = { route: "configured", label: "my provider" };
  assert.equal(refusal("target", "claude"), undefined, "a route the operator configured");
  route = gatewayRoute;
  gateway = "other-gateway";
  assert.equal(refusal("target", "claude"), undefined, "the reading is another gateway's");
  gateway = owner.nodeId;
  clock.monotonicMs = 180_000;
  assert.equal(refusal("target", "claude"), undefined, "stale");
  echo("2");
  const window = { status: "unavailable" };
  receive("claude", grant, 2, "2", JSON.stringify({ ...empty("claude"), accounts: [{ displayLabel: null, provider: "claude",
    observedAt, accountState: "sign-in-required", fiveHour: window, weekly: window }] }));
  assert.equal(usage.read().providers.claude.status, "fresh");
  assert.equal(refusal("target", "claude"), undefined, "an account that needs a sign-in is still an account");
  settings.codex = true;
  settings.mode = "explicit";
  const explicit = echo("3")!.codex!.generation;
  receive("codex", explicit, 1, "3", JSON.stringify(empty("codex")));
  assert.equal(usage.read().providers.codex.status, "fresh");
  assert.equal(refusal("target", "codex"), undefined, "an explicit source can be another balancer on that machine");
});

void test("a reading that began before an account was added no longer counts", () => {
  const { usage, echo, receive, read } = fixture();
  const grant = echo("1")!.claude!.generation;
  receive("claude", grant, 1, "1", JSON.stringify(empty("claude")));
  echo("2");
  usage.discard("claude");
  assert.equal(usage.hasNoAccount("claude", owner.nodeId), false);
  receive("claude", grant, 2, "2", JSON.stringify(empty("claude")));
  assert.equal(usage.hasNoAccount("claude", owner.nodeId), false, "the poll in flight was sent before the add");
  const next = echo("3")!.claude!.generation;
  receive("claude", next, 1, "3", JSON.stringify(empty("claude")));
  assert.equal(read().claude.status, "fresh", "a later poll is taken again");
});

const LISTS = { accounts: { status: "read", rows: [] }, keys: { status: "read", rows: [] } } as const;

/** The host's Gemini cache over a stepped clock. */
function geminiHost() {
  const world = { now: 0, capabilities: ["balancer.accounts"], sent: 0, requests: [] as unknown[],
    answer: (): Promise<ProviderAccountsResult> => Promise.resolve({ status: "usage", ...LISTS }) };
  const read = createGeminiUsage({
    gateway: () => ({ capabilities: world.capabilities }),
    dispatch: (request) => { world.sent += 1; world.requests.push(request); return world.answer(); },
    clock: () => ({ wallMs: Date.parse(observedAt) + world.now, monotonicMs: world.now }),
  });
  /** Asks, lets the started read land, and asks again. */
  const settled = async () => {
    read();
    await setImmediate();
    return read();
  };
  return { world, read, settled };
}

const half = (stale = false, readAt: string = observedAt) => ({ status: "read", rows: [], readAt, stale });

void test("the Gemini balancer is read at most once a minute, and only when asked", async () => {
  const { world, settled } = geminiHost();
  assert.equal(world.sent, 0);
  assert.deepEqual(await settled(), { status: "available", accounts: half(), keys: half() });
  world.now = 59_999;
  await settled();
  assert.equal(world.sent, 1);
  world.now = 60_000;
  await settled();
  assert.deepEqual(world.requests, Array(2).fill({ balancer: "gemini", op: "usage" }));
});

void test("a Gemini read that hangs holds no answer back, and its result lands later", async () => {
  const { world, read } = geminiHost();
  const reply = Promise.withResolvers<ProviderAccountsResult>();
  world.answer = () => reply.promise;
  assert.deepEqual(read(), { status: "unavailable", reason: "reading" });
  const presence = read.readAccountPresence();
  reply.resolve({ status: "usage", ...LISTS });
  assert.equal((await presence).status, "available");
  assert.equal(read().status, "available");
  assert.equal(world.sent, 1);
});

void test("a disconnected gateway is answered without a send", () => {
  const { world, read } = geminiHost();
  world.capabilities = [];
  assert.deepEqual(read(), { status: "unavailable", reason: "unreachable" });
  assert.equal(world.sent, 0);
});

void test("one half's failed Gemini read neither drops nor renews the other half", async () => {
  const { world, settled } = geminiHost();
  await settled();
  const failed = { status: "not-read", reason: "http-server-error" } as const;
  world.answer = () => Promise.resolve({ status: "usage", accounts: LISTS.accounts, keys: failed });
  world.now = 60_000;
  const later = new Date(Date.parse(observedAt) + 60_000).toISOString();
  assert.deepEqual(await settled(), { status: "available", accounts: half(false, later), keys: half(true) });
  world.now = 15 * 60_000;
  assert.deepEqual(await settled(), { status: "available",
    accounts: half(false, new Date(Date.parse(observedAt) + 15 * 60_000).toISOString()), keys: failed });
});

void test("a failed Gemini read keeps the last one as old, and drops it after 15 minutes", async () => {
  const { world, settled } = geminiHost();
  await settled();
  world.answer = () => Promise.reject(new Error("made-up"));
  world.now = 60_000;
  assert.deepEqual(await settled(), { status: "available", accounts: half(true), keys: half(true) });
  const failed = { status: "not-read", reason: "container-stopped" } as const;
  world.answer = () => Promise.resolve({ status: "usage", accounts: failed, keys: failed });
  world.now = 15 * 60_000;
  assert.deepEqual(await settled(), { status: "unavailable", reason: "container-stopped" });
});

void test("a failed Gemini read is still named while the next one runs", async () => {
  const { world, read, settled } = geminiHost();
  const failed = { status: "not-read", reason: "container-stopped" } as const;
  world.answer = () => Promise.resolve({ status: "usage", accounts: failed, keys: failed });
  await settled();
  world.now = 60_000;
  assert.deepEqual(read(), { status: "unavailable", reason: "container-stopped" });
  assert.equal(world.sent, 2);
});

void test("a gateway without a Gemini balancer reads as not installed", async () => {
  const { world, settled } = geminiHost();
  for (const reason of ["not-configured", "not-in-gateway"] as const) {
    world.answer = () => Promise.resolve({ status: "unavailable", reason });
    world.now += 60_000;
    assert.deepEqual(await settled(), { status: "not-installed" }, reason);
  }
});

void test("a Gemini window reads old after 45 minutes or its reset, and a refused one then reads refused", async () => {
  const { world, read, settled } = geminiHost();
  const start = Date.parse(observedAt);
  const at = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
  const window = (after: "refused" | null, resetAt: string) =>
    ({ status: "read" as const, percentUsed: 25, resetAt, measuredAt: at(0), after });
  const row = { state: "active" as const, pausedUntil: null, counts: null,
    limits: { fiveHour: window(null, at(30)), weekly: window("refused", at(5 * 24 * 60)) } };
  const list = { status: "read" as const, rows: [row] };
  world.answer = () => Promise.resolve({ status: "usage", accounts: list, keys: { status: "read", rows: [] } });
  const seen = async (limits: boolean) => {
    await settled();
    const usage = read({ limits });
    assert.ok(usage.status === "available" && usage.accounts.status === "read");
    const [{ fiveHour, weekly }] = usage.accounts.rows as [NonNullable<typeof usage.accounts.rows[number]>];
    return [fiveHour, weekly].map(one => one === undefined ? "none" : one.status === "available" ? one.stale ? "old" : "current" : one.reason);
  };
  assert.deepEqual(await seen(false), ["none", "none"]);
  assert.deepEqual(await seen(true), ["current", "current"]);
  world.now = 30 * 60_000;
  assert.deepEqual(await seen(true), ["old", "current"]);
  world.now = 45 * 60_000 - 1;
  assert.deepEqual(await seen(true), ["old", "current"]);
  assert.equal(read.cachedResetAccounts().length, 1);
  world.now = 45 * 60_000;
  assert.deepEqual(await seen(true), ["old", "refused"]);
  assert.deepEqual(read.cachedResetAccounts(), []);
});

void test("an unrefused Gemini window reads old at 45 minutes, and a stopped one then reads stopped", async () => {
  const { world, read, settled } = geminiHost();
  const start = Date.parse(observedAt);
  const at = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
  const window = (after: "stopped" | null) =>
    ({ status: "read" as const, percentUsed: 25, resetAt: at(5 * 24 * 60), measuredAt: at(0), after });
  const list = { status: "read" as const, rows: [{ state: "active" as const, pausedUntil: null, counts: null,
    limits: { fiveHour: window(null), weekly: window("stopped") } }] };
  world.answer = () => Promise.resolve({ status: "usage", accounts: list, keys: { status: "read", rows: [] } });
  const seen = async () => {
    await settled();
    const usage = read({ limits: true });
    assert.ok(usage.status === "available" && usage.accounts.status === "read");
    const [{ fiveHour, weekly }] = usage.accounts.rows as [NonNullable<typeof usage.accounts.rows[number]>];
    return [fiveHour, weekly].map(one => one === undefined ? "none" : one.status === "available" ? one.stale ? "old" : "current" : one.reason);
  };
  assert.deepEqual(await seen(), ["current", "current"]);
  world.now = 45 * 60_000 - 1;
  assert.deepEqual(await seen(), ["current", "current"]);
  world.now = 45 * 60_000;
  assert.deepEqual(await seen(), ["old", "stopped"]);
});

void test("Gemini limit reads keep their own clock, queue one read behind a count read, and show reading over earlier failures", async () => {
  const { world, read, settled } = geminiHost();
  const readWindow = { status: "read" as const, percentUsed: 25, resetAt: "2026-11-22T14:20:00.000Z", measuredAt: observedAt, after: null };
  const rowWithLimits = { state: "active" as const, pausedUntil: null, counts: null, limits: { fiveHour: readWindow, weekly: readWindow } };

  // Count read completes at t = 0; limit read at t = 5s uses its own clock instead of waiting 60s.
  await settled();
  assert.equal(world.sent, 1);
  world.now = 5_000;
  world.answer = () => Promise.resolve({ status: "usage", accounts: { status: "read", rows: [rowWithLimits] }, keys: LISTS.keys });
  const starting = read({ limits: true });
  assert.ok(starting.status === "available" && starting.limitsReading === true);
  await setImmediate();
  const afterLimits = read({ limits: true });
  assert.ok(afterLimits.status === "available" && afterLimits.limitsReading === undefined && afterLimits.accounts.status === "read");
  assert.equal(afterLimits.accounts.rows[0]?.fiveHour?.status, "available");
  assert.equal(world.sent, 2);
  assert.deepEqual(world.requests[1], { balancer: "gemini", op: "usage", limits: true });
  world.now = 64_999;
  read({ limits: true });
  assert.equal(world.sent, 2, "limit read waits its own 60s clock");

  // Running count read queues one shared limit read behind it, while count callers never see windows or limitsReading.
  world.now = 125_000;
  const countReply = Promise.withResolvers<ProviderAccountsResult>();
  const limitsReply = Promise.withResolvers<ProviderAccountsResult>();
  let calls = 0;
  world.answer = () => ++calls === 1 ? countReply.promise : limitsReply.promise;
  const duringCount = read();
  assert.equal(duringCount.status, "available");
  assert.equal("limitsReading" in duringCount, false);
  const queuedFirst = read({ limits: true });
  const queuedSecond = read({ limits: true });
  assert.ok(queuedFirst.status === "available" && queuedFirst.limitsReading === true);
  assert.ok(queuedSecond.status === "available" && queuedSecond.limitsReading === true);
  assert.equal(world.sent, 3, "queued behind running count read");

  countReply.resolve({ status: "usage", accounts: { status: "read", rows: [{ state: "active", pausedUntil: null, counts: null }] }, keys: LISTS.keys });
  await setImmediate();
  assert.equal(world.sent, 4, "exactly one queued limit read starts when count read settles");
  assert.deepEqual(world.requests[3], { balancer: "gemini", op: "usage", limits: true });
  const sharedRead = read({ limits: true });
  assert.ok(sharedRead.status === "available" && sharedRead.limitsReading === true && sharedRead.accounts.status === "read");
  assert.deepEqual(sharedRead.accounts.rows[0]?.fiveHour, { status: "unavailable", reason: "reading" });
  const plainDuringLimits = read();
  assert.ok(plainDuringLimits.status === "available" && plainDuringLimits.limitsReading === undefined && plainDuringLimits.accounts.status === "read");
  assert.equal(plainDuringLimits.accounts.rows[0]?.fiveHour, undefined);
  assert.equal(world.sent, 4, "several askers share the single running limit read");

  limitsReply.resolve({ status: "usage", accounts: { status: "read", rows: [rowWithLimits] }, keys: LISTS.keys });
  await setImmediate();
  const done = read({ limits: true });
  assert.ok(done.status === "available" && done.limitsReading === undefined && done.accounts.status === "read");
  assert.equal(done.accounts.rows[0]?.fiveHour?.status, "available");

  // Earlier failure stays visible to count reads, but limit reads report limits-reading until settled.
  const failing = geminiHost();
  const stopped = { status: "not-read", reason: "container-stopped" } as const;
  failing.world.answer = () => Promise.resolve({ status: "usage", accounts: stopped, keys: stopped });
  await failing.settled();
  failing.world.now = 60_000;
  const held = Promise.withResolvers<ProviderAccountsResult>();
  failing.world.answer = () => held.promise;
  assert.deepEqual(failing.read({ limits: true }), { status: "unavailable", reason: "reading", limitsReading: true });
  assert.deepEqual(failing.read(), { status: "unavailable", reason: "container-stopped" });
  held.resolve({ status: "usage", accounts: stopped, keys: stopped });
  await setImmediate();
  assert.deepEqual(failing.read({ limits: true }), { status: "unavailable", reason: "container-stopped" });
});

void test("a queued Gemini limits read starts only while a caller is still asking", async () => {
  const { world, read } = geminiHost();
  const countReply = Promise.withResolvers<ProviderAccountsResult>();
  world.answer = () => countReply.promise;
  read();
  assert.deepEqual(read({ limits: true }), { status: "unavailable", reason: "reading", limitsReading: true });
  world.now = USAGE_REQUEST_DEADLINE_MS;
  countReply.resolve({ status: "usage", ...LISTS });
  await setImmediate();
  assert.equal(world.sent, 1, "nobody asked within one request deadline, so the queued limits read does not start");

  world.now += 60_000;
  const secondCount = Promise.withResolvers<ProviderAccountsResult>();
  const limitsReply = Promise.withResolvers<ProviderAccountsResult>();
  let calls = 0;
  world.answer = () => ++calls === 1 ? secondCount.promise : limitsReply.promise;
  read();
  read({ limits: true });
  world.now += 4_000;
  read({ limits: true });
  world.now += USAGE_REQUEST_DEADLINE_MS - 1;
  secondCount.resolve({ status: "usage", ...LISTS });
  await setImmediate();
  assert.equal(world.sent, 3, "a recent limits caller keeps the queued limits read alive");
  limitsReply.resolve({ status: "usage", ...LISTS });
  await setImmediate();
});

void test("a failed Gemini limits read over a warm cache keeps old windows marked old and turns stored failures into reading on the next read", async () => {
  const { world, read } = geminiHost();
  const readWindow = { status: "read" as const, percentUsed: 25, resetAt: "2026-11-22T14:20:00.000Z", measuredAt: observedAt, after: null };
  const failedWindow = { status: "unavailable" as const, reason: "failed" as const };
  world.answer = () => Promise.resolve({
    status: "usage",
    accounts: { status: "read", rows: [
      { state: "active", pausedUntil: null, counts: null, limits: { fiveHour: readWindow, weekly: readWindow } },
      { state: "active", pausedUntil: null, counts: null, limits: { fiveHour: failedWindow, weekly: failedWindow } },
    ] },
    keys: LISTS.keys,
  });
  read({ limits: true });
  await setImmediate();
  assert.equal(read({ limits: true }).status, "available");

  world.now = 60_000;
  world.answer = () => Promise.reject(new Error("made-up"));
  read({ limits: true });
  await setImmediate();
  const afterFailure = read({ limits: true });
  assert.ok(afterFailure.status === "available" && afterFailure.limitsReading === undefined && afterFailure.accounts.status === "read");
  assert.equal(afterFailure.accounts.stale, true, "failed limits read marks warm cached accounts old");
  assert.equal(afterFailure.accounts.rows[0]?.fiveHour?.status, "available");
  assert.equal(afterFailure.accounts.rows[0]?.fiveHour.percentUsed, 25);
  assert.deepEqual(afterFailure.accounts.rows[1]?.fiveHour, failedWindow);

  world.now = 120_000;
  const nextRead = Promise.withResolvers<ProviderAccountsResult>();
  world.answer = () => nextRead.promise;
  const retrying = read({ limits: true });
  assert.ok(retrying.status === "available" && retrying.limitsReading === true && retrying.accounts.status === "read");
  assert.equal(retrying.accounts.rows[0]?.fiveHour?.status, "available");
  assert.deepEqual(retrying.accounts.rows[1]?.fiveHour, { status: "unavailable", reason: "reading" });
  assert.deepEqual(retrying.accounts.rows[1]?.weekly, { status: "unavailable", reason: "reading" });
  nextRead.resolve({ status: "usage", ...LISTS });
  await setImmediate();
});

void test("the installed balancers and their machines come from the gateway and the usage sources", () => {
  const names = new Map([["gateway", "gateway-box"], ["elsewhere", "other-box"]]);
  const relay = (...balancers: ("claude" | "codex" | "gemini")[]) => ({ gatewayNodeId: "gateway", balancers });
  const at = (machine: string) => ({ machine });
  for (const [label, modelRelay, providerUsage, expected] of [
    ["all three, with no usage source to read codex", relay("claude", "codex", "gemini"), undefined,
      { claude: at("gateway-box"), codex: at("gateway-box"), gemini: at("gateway-box") }],
    ["only one", relay("codex"), undefined, { codex: at("gateway-box") }],
    ["none", undefined, undefined, {}],
    ["a source of its own", undefined, { codex: { mode: "explicit" as const, nodeId: "elsewhere" } }, { codex: at("other-box") }],
    ["a machine with no name", undefined, { claude: { mode: "explicit" as const, nodeId: "unnamed" } }, { claude: {} }],
  ] as const) {
    assert.deepEqual(balancerMachines({ config: { modelRelay, sidecar: { providerUsage } }, recordedMachine: undefined,
      nameFor: (nodeId) => names.get(nodeId) }), expected, label);
  }
});

void test("an unreadable gateway placement keeps installed balancers without a machine name", () => {
  const view = balancerMachines({ config: { modelRelay: { gatewayNodeId: "gateway", balancers: ["claude"] }, sidecar: {} },
    recordedMachine: null, nameFor: () => "gateway-box" });
  assert.deepEqual(view, { claude: {} });
});

void test("Reset news joins two reports and survives a restart with independent source failures", async context => {
  const { ResetNews } = await import("../src/reset-news.ts");
  const directory = mkdtempSync(join(tmpdir(), "cairn-reset-"));
  let now = Date.parse(observedAt);
  const hour = 3_600_000;
  let enabled = true;
  let hasCodex: boolean | undefined = false;
  let reads = 0;
  let event = "123";
  let watch = false;
  let throttled = false;
  let malformed = false;
  const notices = new Map<string, string>();
  const errors: unknown[] = [];
  const create = () => new ResetNews({
    path: join(directory, "news.sqlite"), now: () => now, enabled: () => enabled,
    accounts: () => ({ presence: hasCodex === undefined ? {} : { codex: hasCodex }, codexWeeks: ["Plan: 40% left", ...Array.from({ length: 255 }, () => "界".repeat(80))] }),
    fetch: (url, init) => {
      reads++;
      assert.equal(new Headers(init?.headers).get("User-Agent"), "limit-reset-reader");
      const link = `https://x.com/provider/status/${event}`;
      if (url.hostname === "si-resets.com") {
        if (throttled) return Promise.resolve(new Response(null, { status: 429, headers: { "Retry-After": "7200" } }));
        if (malformed) return Promise.resolve(Response.json({ data: "invalid" }));
        return Promise.resolve(Response.json({ data: [{
          id: "codex", scheduled_reset: null,
          active_watch: watch ? { tweet_id: "789", tweet_url: "https://x.com/provider/status/789",
            reset_type: "full", observed_at: new Date(now).toISOString(), text: "Reset tomorrow" } : null,
          latest_reset: { id: event, kind: "reset", reset_type: "full", announced: true,
            announced_at: new Date(event === "123" ? Date.parse(observedAt) : now).toISOString(), source: { url: link } },
        }] }));
      }
      return Promise.resolve(Response.json({ providers: { openai: {
        latest_event: { provider: "openai", type: "regular", occurred_at: new Date(event === "123" ? Date.parse(observedAt) : now).toISOString(), source_url: link },
      } } }));
    },
    post: (key, text) => { if (!notices.has(key)) notices.set(key, text); return true; },
    onError: error => { errors.push(error); },
  });
  let news = create();
  context.after(() => {
    news.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await news.poll();
  assert.equal(reads, 0);
  hasCodex = true;
  enabled = false;
  await news.poll();
  assert.equal(reads, 0);
  enabled = true;
  await news.poll();
  assert.equal(notices.size, 0);
  now += hour;
  event = "456";
  watch = true;
  await news.poll();
  assert.equal(notices.size, 2);
  assert.match([...notices.values()][0]!, /Codex reset announced.*\n“Reset tomorrow”\nhttps:\/\/x.com\/provider\/status\/789\nPlan: 40% left/u);
  assert.ok(Buffer.byteLength([...notices.values()][0]!) < 6000);
  assert.match([...notices.values()][0]!, /and [1-9]\d* more/u);
  assert.match([...notices.values()][1]!, /Codex reset reported.*\nhttps:\/\/x.com\/provider\/status\/456\nData from SI Resets:.*\nData from WhenAIReset:/u);
  news.close();
  news = create();
  hasCodex = undefined;
  await news.poll();
  assert.deepEqual(news.read(), { si: "read", when: "read", announced: ["codex"] });
  assert.equal(reads, 4);
  now += 17;
  assert.equal(news.nextPollDelay(), hour - 17);
  now += hour - 17;
  throttled = true;
  await news.poll();
  assert.deepEqual(news.read(), { si: "unread", when: "read", announced: [] });
  now += hour;
  await news.poll();
  assert.equal(reads, 7);
  throttled = false;
  malformed = true;
  now += hour;
  await news.poll();
  assert.equal(reads, 9);
  assert.equal(errors.length, 2);
  assert.equal(notices.size, 2);
});

void test("A recovered source reports a new reset and can add a claim deadline for the same post", async context => {
  const { ResetNews } = await import("../src/reset-news.ts");
  const directory = mkdtempSync(join(tmpdir(), "cairn-reset-"));
  const hour = 3_600_000;
  let now = Date.parse(observedAt);
  let siAvailable = false;
  const occurred = new Date(now + hour / 2).toISOString();
  const link = "https://example.com/claimable";
  const notices = new Map<string, string>();
  const news = new ResetNews({
    path: join(directory, "news.sqlite"), enabled: () => true, now: () => now,
    accounts: () => ({ presence: { claude: true }, codexWeeks: [] }),
    fetch: url => Promise.resolve(url.hostname === "si-resets.com"
      ? siAvailable ? Response.json({ data: [{ id: "claude", active_watch: null, scheduled_reset: null,
        latest_reset: { id: "claimable", kind: "reset", reset_type: "banked", announced: true,
          usable_until: "2026-11-23T18:00:00.000Z", source: { url: link } },
      }] }) : new Response(null, { status: 503 })
      : Response.json({ providers: { anthropic: { latest_event: now < Date.parse(occurred) ? null : {
        provider: "anthropic", type: "regular", occurred_at: occurred, source_url: link,
      } } } })),
    post: (key, text) => { if (!notices.has(key)) notices.set(key, text); return true; },
    onError: error => assert.match(String(error), /SI Resets unread/u),
  });
  context.after(() => {
    news.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await news.poll();
  assert.equal(notices.size, 0);
  now += hour;
  await news.poll();
  assert.match([...notices.values()][0]!, /^Claude reset reported\./u);
  now += hour;
  siAvailable = true;
  await news.poll();
  assert.match([...notices.values()][1]!, /^Claim the Claude reset in Settings before Nov 23, 1:00 PM ET\./u);
  assert.equal(notices.size, 2);
});

void test("A corrupt stored reset reading is logged once and the other source is restored", async context => {
  const { ResetNews } = await import("../src/reset-news.ts");
  const directory = mkdtempSync(join(tmpdir(), "cairn-reset-"));
  const path = join(directory, "news.sqlite");
  const errors: unknown[] = [];
  const create = () => new ResetNews({
    path, enabled: () => true, now: () => Date.parse(observedAt),
    accounts: () => ({ presence: { codex: true }, codexWeeks: [] }),
    fetch: url => Promise.resolve(url.hostname === "si-resets.com"
      ? Response.json({ data: [{ id: "codex", scheduled_reset: null, active_watch: null, latest_reset: null }] })
      : Response.json({ providers: { openai: { latest_event: null } } })),
    post: () => true, onError: error => { errors.push(error); },
  });
  let news = create();
  context.after(() => { news.close(); rmSync(directory, { recursive: true, force: true }); });
  await news.poll();
  news.close();
  const database = new DatabaseSync(path);
  database.prepare("UPDATE source_status SET data = '{}' WHERE id = 'si'").run();
  database.close();
  news = create();
  await news.poll();
  assert.deepEqual(news.read(), { si: "unread", when: "read", announced: [] });
  news.close();
  news = create();
  await news.poll();
  assert.equal(errors.length, 1);
});

void test("A pending reset survives restart and malformed tracker data cannot clear it", async context => {
  const { ResetNews } = await import("../src/reset-news.ts");
  const directory = mkdtempSync(join(tmpdir(), "cairn-reset-"));
  const hour = 3_600_000;
  const base = Date.parse(observedAt);
  let now = base;
  let used = 70;
  let malformed = false;
  let accept = true;
  let lateReport = false;
  const attempts: string[] = [];
  const delivered = new Map<string, string>();
  const create = () => new ResetNews({
    path: join(directory, "news.sqlite"), enabled: () => true, now: () => now,
    accounts: () => ({ presence: { gemini: true }, codexWeeks: [],
      samples: { gemini: [{ id: "stable", used, measuredAt: now, refreshAt: used === 0 ? null : base + 8 * hour }] } }),
    fetch: url => Promise.resolve(url.hostname === "si-resets.com"
      ? Response.json({ data: [{ id: "gemini", active_watch: null,
        scheduled_reset: malformed ? { tweet_id: "123", tweet_url: "https://x.com/provider/status/123",
          reset_type: "full", scheduled_for: "unreadable" } : null,
        latest_reset: lateReport ? { id: "late", kind: "reset", reset_type: "full", announced: false,
          announced_at: new Date(base + hour).toISOString() } : null }] })
      : Response.json({ providers: { google: { latest_event: null } } })),
    post: (key, message) => {
      attempts.push(key);
      delivered.set(key, message);
      return accept;
    },
    onError: error => assert.match(String(error), /SI Resets unread/u),
  });
  let news = create();
  context.after(() => { news.close(); rmSync(directory, { recursive: true, force: true }); });
  await news.poll();
  now += hour;
  used = 0;
  malformed = true;
  await news.poll();
  now += hour;
  await news.poll();
  assert.equal(delivered.size, 0);
  news.close();
  news = create();
  now += hour;
  malformed = false;
  accept = false;
  await news.poll();
  assert.equal(delivered.size, 1);
  news.close();
  news = create();
  accept = true;
  await news.poll();
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
  assert.equal(delivered.size, 1);
  await news.poll();
  assert.equal(attempts.length, 2);
  now += 49 * hour;
  lateReport = true;
  await news.poll();
  assert.equal(attempts.length, 2);
  assert.match([...delivered.values()][0]!, /^Gemini looks like a reset, no site reports it\./u);
});

void test("Two trackers and two account drops across polls produce one attributed confirmation", async context => {
  const { ResetNews } = await import("../src/reset-news.ts");
  const directory = mkdtempSync(join(tmpdir(), "cairn-reset-"));
  const hour = 3_600_000;
  const base = Date.parse(observedAt);
  let now = base;
  let first = 70;
  let second = 80;
  let measured = base;
  let siAvailable = true;
  const entries = new Map<string, string>();
  const tick = () => new Date(base + hour).toISOString();
  const news = new ResetNews({
    path: join(directory, "news.sqlite"), enabled: () => true, now: () => now,
    accounts: () => ({ presence: { codex: true }, codexWeeks: [], samples: {
      codex: [first, second].map((used, index) => ({
        id: `account-${index}`, used, measuredAt: index === 1 && second === 80 ? base : measured, refreshAt: base + 8 * hour,
      })),
    } }),
    fetch: url => Promise.resolve(url.hostname === "si-resets.com"
      ? !siAvailable ? new Response(null, { status: 503 }) : Response.json({ data: [{ id: "codex", active_watch: null, scheduled_reset: null, latest_reset: now === base ? null : {
        id: "first-tracker", kind: "reset", reset_type: "full", announced: false, announced_at: tick(),
      } }] })
      : Response.json({ providers: { openai: { latest_event: now === base ? null : {
        provider: "openai", type: "regular", occurred_at: tick(), source_url: "https://example.com/reset",
      } } } })),
    post: (key, message) => { entries.set(key, message); return true; },
    onError: error => assert.match(String(error), /SI Resets unread/u),
  });
  context.after(() => { news.close(); rmSync(directory, { recursive: true, force: true }); });
  await news.poll();
  now += hour;
  siAvailable = false;
  measured = now + 2 * hour;
  first = 0;
  await news.poll();
  assert.equal(entries.size, 0);
  measured = now;
  now += hour;
  await news.poll();
  assert.equal(entries.size, 1);
  now += hour;
  measured += hour;
  second = 0;
  siAvailable = true;
  await news.poll();
  assert.equal(entries.size, 1);
  assert.match([...entries.values()][0]!, /Codex reset landed\./u);
  assert.match([...entries.values()][0]!, /Data from SI Resets:[^\n]+\nData from WhenAIReset:/u);
  assert.match([...entries.values()][0]!, /Account 1: 70% to 0% · Account 2: 80% to 0%/u);
});

void test("Restart keeps a posted group together when a late report matches one account", async context => {
  const { ResetNews } = await import("../src/reset-news.ts");
  const directory = mkdtempSync(join(tmpdir(), "cairn-reset-"));
  const hour = 3_600_000;
  const base = Date.parse(observedAt);
  let now = base;
  let late = false;
  let interrupt = true;
  const attempts: string[] = [];
  const entries = new Map<string, string>();
  const create = () => new ResetNews({
    path: join(directory, "news.sqlite"), enabled: () => true, now: () => now,
    accounts: () => ({ presence: { gemini: true }, codexWeeks: [], samples: {
      gemini: ["first", "second"].map((id, index) => ({
        id, used: now === base ? 70 : 0,
        measuredAt: now === base ? base - (1 - index) * hour / 2 : base + hour,
        refreshAt: now === base ? base + 8 * hour : null,
      })),
    } }),
    fetch: url => Promise.resolve(url.hostname === "si-resets.com"
      ? Response.json({ data: [{ id: "gemini", active_watch: null, scheduled_reset: null, latest_reset: late ? {
        id: "late-reset", kind: "reset", reset_type: "full", announced: false,
        announced_at: new Date(base - hour / 4).toISOString(),
      } : null }] })
      : Response.json({ providers: { google: { latest_event: null } } })),
    post: (key, message) => {
      attempts.push(message);
      entries.set(key, entries.get(key) ?? message);
      if (interrupt) throw new Error("Interrupted after inbox write");
      return true;
    },
    onError: error => assert.match(String(error), /Interrupted after inbox write/u),
  });
  let news = create();
  context.after(() => { news.close(); rmSync(directory, { recursive: true, force: true }); });
  await news.poll();
  now += hour;
  await news.poll();
  now += hour;
  await news.poll();
  assert.equal(entries.size, 1);
  assert.match([...entries.values()][0]!, /Account 1: 70% to 0% · Account 2: 70% to 0%/u);
  news.close();
  news = create();
  now += hour;
  late = true;
  interrupt = false;
  await news.poll();
  assert.equal(entries.size, 1);
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
  now += 49 * hour;
  await news.poll();
  assert.equal(entries.size, 1);
});

void test("Unlisted account drops one hour and one second apart share a notice", async context => {
  const { ResetNews } = await import("../src/reset-news.ts");
  const directory = mkdtempSync(join(tmpdir(), "cairn-reset-"));
  const hour = 3_600_000;
  const base = Date.parse(observedAt);
  let now = base;
  const notices = new Map<string, string>();
  const news = new ResetNews({
    path: join(directory, "news.sqlite"), enabled: () => true, now: () => now,
    accounts: () => ({ presence: { codex: true }, codexWeeks: [], samples: {
      codex: [base + hour, base + 2 * hour + 1000].map((dropAt, index) => ({
        id: `account-${index}`, used: now >= dropAt ? 0 : 70,
        measuredAt: now >= dropAt ? dropAt : base,
        refreshAt: base + 8 * hour,
      })),
    } }),
    fetch: url => Promise.resolve(Response.json(url.hostname === "si-resets.com"
      ? { data: [{ id: "codex", active_watch: null, scheduled_reset: null, latest_reset: null }] }
      : { providers: { openai: { latest_event: null } } })),
    post: (key, message) => { notices.set(key, message); return true; },
    onError: error => { throw error; },
  });
  context.after(() => { news.close(); rmSync(directory, { recursive: true, force: true }); });
  await news.poll();
  now += hour;
  await news.poll();
  now += hour + 1000;
  await news.poll();
  now += hour;
  await news.poll();
  assert.equal(notices.size, 1);
  assert.match([...notices.values()][0]!, /Account 1: 70% to 0% · Account 2: 70% to 0%/u);
});

void test("A late report matching the second account joins the first drop incident", async context => {
  const { ResetNews } = await import("../src/reset-news.ts");
  const directory = mkdtempSync(join(tmpdir(), "cairn-reset-"));
  const hour = 3_600_000;
  const base = Date.parse(observedAt);
  let now = base;
  const notices = new Map<string, string>();
  const news = new ResetNews({
    path: join(directory, "news.sqlite"), enabled: () => true, now: () => now,
    accounts: () => ({ presence: { codex: true }, codexWeeks: [], samples: {
      codex: [base + hour, base + 2 * hour + 1000].map((dropAt, index) => ({
        id: `account-${index}`, used: now >= dropAt ? 0 : 70,
        measuredAt: now >= dropAt ? dropAt : base + (index === 1 && now > base ? hour : 0),
        refreshAt: base + 8 * hour,
      })),
    } }),
    fetch: url => Promise.resolve(Response.json(url.hostname === "si-resets.com"
      ? { data: [{ id: "codex", active_watch: null, scheduled_reset: null, latest_reset: now < base + 2 * hour + 1000 ? null : {
        id: "late-reset", kind: "reset", reset_type: "full", announced: false,
        announced_at: new Date(base + 2 * hour).toISOString(),
      } }] }
      : { providers: { openai: { latest_event: null } } })),
    post: (key, message) => { notices.set(key, message); return true; },
    onError: error => { throw error; },
  });
  context.after(() => { news.close(); rmSync(directory, { recursive: true, force: true }); });
  await news.poll();
  now += hour;
  await news.poll();
  now += hour + 1000;
  await news.poll();
  now += hour;
  await news.poll();
  assert.equal(notices.size, 1);
  assert.match([...notices.values()][0]!, /^Codex reset landed\./u);
  assert.match([...notices.values()][0]!, /Account 1: 70% to 0% · Account 2: 70% to 0%/u);
});

void test("An interrupted undelivered drop expires after restart", async context => {
  const { ResetNews } = await import("../src/reset-news.ts");
  const directory = mkdtempSync(join(tmpdir(), "cairn-reset-"));
  const path = join(directory, "news.sqlite");
  const hour = 3_600_000;
  const base = Date.parse(observedAt);
  let now = base;
  let calls = 0;
  const create = () => new ResetNews({
    path, enabled: () => true, now: () => now,
    accounts: () => ({ presence: { codex: true }, codexWeeks: [], samples: { codex: [{
      id: "account", used: now === base ? 70 : 0,
      measuredAt: Math.min(now, base + hour), refreshAt: base + 8 * hour,
    }] } }),
    fetch: url => Promise.resolve(Response.json(url.hostname === "si-resets.com"
      ? { data: [{ id: "codex", active_watch: null, scheduled_reset: null, latest_reset: null }] }
      : { providers: { openai: { latest_event: null } } })),
    post: () => { calls++; throw new Error("Interrupted post"); },
    onError: error => assert.match(String(error), /Interrupted post/u),
  });
  let news = create();
  context.after(() => { news.close(); rmSync(directory, { recursive: true, force: true }); });
  await news.poll();
  now += hour;
  await news.poll();
  now += hour;
  await news.poll();
  assert.equal(calls, 1);
  news.close();
  news = create();
  now += 49 * hour;
  await news.poll();
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(database.prepare("SELECT 1 FROM reset_incidents").get(), undefined);
  } finally { database.close(); }
  assert.equal(calls, 1);
});

void test("Muse catalog presence changes only with evidence from the same machine", async context => {
  const { ResetNews } = await import("../src/reset-news.ts");
  const directory = mkdtempSync(join(tmpdir(), "cairn-reset-"));
  const path = join(directory, "news.sqlite");
  let catalogs: [string, boolean][] = [["muse-machine", true]];
  const create = () => new ResetNews({
    path, enabled: () => true, now: () => Date.parse(observedAt),
    accounts: () => ({ presence: {}, codexWeeks: [], museCatalogs: catalogs }),
    fetch: url => Promise.resolve(Response.json(url.hostname === "si-resets.com"
      ? { data: [{ id: "musecode", active_watch: null, scheduled_reset: null, latest_reset: null }] }
      : { providers: { openai: { latest_event: null } } })),
    post: () => true,
    onError: error => { throw error; },
  });
  let news = create();
  context.after(() => { news.close(); rmSync(directory, { recursive: true, force: true }); });
  await news.poll();
  news.close();
  news = create();
  catalogs = [["other-machine", false]];
  await news.poll();
  assert.equal(news.read()?.si, "read");
  catalogs = [["muse-machine", false]];
  await news.poll();
  assert.equal(news.read(), undefined);
});

const postsHour = 3_600_000;
const postEpoch = 1288834974657n;
const idAt = (time: number) => ((BigInt(time) - postEpoch) << 22n).toString();
const postRow = (id: string, full_text = "Reset coming soon", screen_name = "thsottiaux") =>
  ({ id_str: id, full_text, user: { screen_name } });
const postPage = (tweets: unknown[], next_cursor: string | null = null) => Response.json({ tweets, next_cursor });

async function resetPostsFixture(context: TestContext, start = Date.parse(observedAt), realKey = false) {
  const { ResetNews } = await import("../src/reset-news.ts");
  const prefix = join(tmpdir(), "cairn-reset-posts-");
  const directory = realpathSync(realKey ? await privateTempDirectory(prefix) : mkdtempSync(prefix));
  const path = join(directory, "news.sqlite");
  const keyPath = join(directory, "posts-key");
  const key = "fake-credential-for-reset-tests";
  const repair = () => { writeFileSync(keyPath, key, { mode: 0o600 }); chmodSync(keyPath, 0o600); };
  repair();
  const state = { now: start, posts: () => postPage([]), allow: true, used: 70, secondUsed: undefined as number | undefined, refreshHours: 8, interrupt: false, measuredAt: undefined as number | undefined,
    watch: null as string | null, scheduledFor: undefined as string | undefined, landed: null as string | null, siLanded: null as string | null,
    siReadable: true, landedAt: undefined as number | undefined, keys: 0, keyDelay: 0, codex: true, gemini: true };
  const requests: URL[] = [];
  const errors: string[] = [];
  const notices = new Map<string, string>();
  const deliveries: { id: string; update: boolean | "announced" | "landed" | "drop" | undefined }[] = [];
  const reads = new Set<InstanceType<typeof ResetNews>>();
  const openNews = (...settings: [unknown?, string?]) => {
    const news = new ResetNews({
      path: settings[1] ?? path, resetPosts: settings.length === 0 ? { keyPath } : settings[0], now: () => state.now, enabled: () => true,
      ...(realKey ? {} : { readSecret: (file: string) => {
        state.keys++;
        state.now += state.keyDelay;
        return Promise.resolve(existsSync(file) ? key : { refused: `missing ${file}`, cause: { code: "ENOENT", value: key } });
      } }),
      accounts: () => ({ presence: { codex: state.codex, gemini: state.gemini, claude: true }, codexWeeks: [], samples: {
        codex: [
          { id: "account", used: state.used, measuredAt: state.measuredAt ?? state.now, refreshAt: state.now + state.refreshHours * postsHour },
          ...(state.secondUsed === undefined ? [] : [{ id: "second", used: state.secondUsed, measuredAt: state.now,
            refreshAt: state.now + state.refreshHours * postsHour }]),
        ],
      } }),
      fetch: (url, init) => {
        if (url.hostname === "api.socialdata.tools") {
          requests.push(url);
          assert.equal(url.pathname, "/twitter/search");
          assert.equal(url.searchParams.get("type"), "Latest");
          assert.match(url.searchParams.get("query")!, /^\(from:thsottiaux OR from:_mohansolo OR from:_anshulr\) since_id:\d+$/u);
          assert.equal(new Headers(init?.headers).get("Authorization"), `Bearer ${key}`);
          assert.equal(init.redirect, "error");
          assert.ok(!url.href.includes(key));
          return Promise.resolve(state.posts());
        }
        if (url.hostname === "si-resets.com") return Promise.resolve(state.siReadable ? Response.json({ data: [{
          id: "codex", scheduled_reset: null, latest_reset: state.siLanded === null ? null : {
            id: "si-landing", kind: "reset", reset_type: "full", announced: true,
            announced_at: new Date(state.landedAt ?? state.now - postsHour).toISOString(),
            source: { url: `https://x.com/thsottiaux/status/${state.siLanded}` },
          }, active_watch: state.watch === null ? null : {
            tweet_id: state.watch, tweet_url: `https://x.com/thsottiaux/status/${state.watch}`,
            observed_at: new Date(state.now).toISOString(), scheduled_for: state.scheduledFor, reset_type: "full",
          },
        }] }) : new Response(null, { status: 503 }));
        return Promise.resolve(Response.json({ providers: { openai: { latest_event: state.landed === null ? null : {
          provider: "openai", type: "regular", occurred_at: new Date(state.landedAt ?? state.now - postsHour).toISOString(),
          source_url: `https://x.com/thsottiaux/status/${state.landed}`,
        } } } }));
      },
      post: (id, text, update) => {
        deliveries.push({ id, update });
        if (state.allow) notices.set(id, text);
        if (state.interrupt) throw new Error("Interrupted post");
        return state.allow;
      },
      onError: error => errors.push(String(error)),
    });
    reads.add(news);
    const close = news.close.bind(news);
    news.close = () => { if (reads.delete(news)) close(); };
    return news;
  };
  const inspect = (sql: string) => {
    const database = new DatabaseSync(path);
    try { return database.prepare(sql).all(); } finally { database.close(); }
  };
  context.after(() => { for (const news of reads) news.close(); rmSync(directory, { recursive: true, force: true }); });
  return { state, notices, deliveries, requests, errors, inspect, openNews, repair, directory, key };
}

void test("SocialData claims the hour once and waits an hour after a short 429", async context => {
  const { state, requests, openNews } = await resetPostsFixture(context);
  state.posts = () => new Response(null, { status: 429, headers: { "Retry-After": "2" } });
  const first = openNews();
  await Promise.all([first.poll(), openNews().poll()]);
  assert.equal(requests.length, 1);
  assert.equal(first.nextPollDelay(), postsHour);
  state.now += 2_000;
  await first.poll();
  assert.equal(requests.length, 1);
  state.now += postsHour;
  await first.poll();
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.searchParams.get("query"), requests[1]!.searchParams.get("query"));
  state.now += postsHour;
  state.keyDelay = 2 * postsHour;
  state.posts = () => postPage([]);
  await first.poll();
  assert.equal(first.nextPollDelay(), 1_000);
  state.keyDelay = 0;
  const keyReads = state.keys;
  await first.poll();
  assert.equal(state.keys, keyReads);
  assert.equal(requests.length, 3);
  const query = () => requests.at(-1)?.searchParams.get("query")?.split("since_id:")[1];
  state.now += postsHour;
  const successfulAt = state.now - postsHour;
  state.posts = () => new Response(null, { status: 503 });
  await first.poll();
  assert.equal(query(), idAt(successfulAt - 2 * postsHour));
  state.now += postsHour;
  await first.poll();
  assert.equal(query(), idAt(successfulAt - 2 * postsHour));
  state.now += 48 * postsHour;
  state.posts = () => postPage([]);
  await first.poll();
  assert.equal(query(), idAt(state.now - 48 * postsHour));
  assert.equal(first.read()?.posts, "incomplete");
  state.codex = state.gemini = false;
  state.now += postsHour;
  const count = requests.length;
  await first.poll();
  assert.equal(requests.length, count);
  assert.equal(first.read()?.posts, undefined);
});

void test("SocialData omits absent settings and rechecks a refused key with an old due row", async context => {
  const { state, requests, errors, openNews, repair, directory } = await resetPostsFixture(context);
  const disabled = openNews(null);
  await disabled.poll();
  assert.equal(disabled.read()?.posts, "refused");
  assert.equal(requests.length, 0);
  const news = openNews();
  await news.poll();
  assert.equal(requests.length, 1);
  news.close();
  rmSync(join(directory, "posts-key"));
  state.now += postsHour;
  const refused = openNews();
  await refused.poll();
  assert.equal(refused.read()?.posts, "refused");
  assert.equal(refused.nextPollDelay(), 300_000);
  assert.equal(errors.at(-1), `Error: SocialData key refused: ENOENT: ${join(directory, "posts-key")}`);
  await refused.poll();
  assert.equal(errors.filter(error => error.includes("key refused")).length, 2);
  assert.equal(requests.length, 1);
  state.now += 300_000;
  await refused.poll();
  assert.equal(errors.filter(error => error.includes("key refused")).length, 2);
  repair();
  state.now += 300_000;
  await refused.poll();
  assert.equal(refused.read()?.posts, "read");
  assert.equal(requests.length, 2);
  refused.close();
  state.now += postsHour;
  const removed = openNews(undefined);
  await removed.poll();
  assert.equal(removed.read()?.posts, undefined);
  assert.equal(removed.nextPollDelay(), postsHour);
  assert.equal(requests.length, 2);
});

void test("SocialData saves partial reads and retries delivery across restart", async context => {
  const { state, notices, requests, openNews } = await resetPostsFixture(context);
  const id = idAt(state.now);
  state.allow = false;
  state.posts = () => requests.length === 1 ? postPage([postRow(id)], "more") : new Response(null, { status: 500 });
  const first = openNews();
  await first.poll();
  assert.equal(first.read()?.posts, "incomplete");
  assert.equal(requests[1]?.searchParams.get("cursor"), "more");
  assert.equal(notices.size, 0);
  first.close();
  state.now += 4 * postsHour;
  state.allow = true;
  const restarted = openNews();
  await restarted.poll();
  assert.equal(restarted.read()?.posts, "unread");
  assert.equal(requests[0]?.searchParams.get("query"), requests[2]?.searchParams.get("query"));
  assert.match([...notices.values()][0] ?? "", /@thsottiaux mentioned a reset\./u);
  assert.equal(notices.size, 1);
});

void test("SocialData bounds pages and validates rows before filtering reset text", async context => {
  for (const [mode, expected, count] of [
    ["limit", "incomplete", 5], ["repeat", "incomplete", 2], ["duplicates", "read", 3],
    ["bad", "unread", 1], ["empty", "read", 2], ["filtered", "read", 1],
    ["second failure", "incomplete", 2], ["401", "refused", 1], ["403", "refused", 1],
  ] as const) {
    const { state, requests, notices, openNews } = await resetPostsFixture(context);
    const news = openNews();
    await news.poll();
    state.now += postsHour;
    requests.length = 0;
    const id = idAt(state.now - 100);
    state.posts = () => {
      const page = requests.length;
      if (mode === "bad") return postPage([{ id_str: id }], "next");
      if (mode === "empty" && page === 2) return postPage([], "unused-next");
      if (mode === "second failure" && page === 2) return new Response(null, { status: 503 });
      if (mode === "401" || mode === "403") return new Response("private response", { status: Number(mode) });
      if (mode === "duplicates" && page === 3) return postPage([postRow(idAt(state.now - 101))]);
      if (mode === "filtered") return postPage([
        {}, { ...postRow(id), retweeted_status: {} }, { ...postRow(id, "New policy"), id_str: idAt(state.now - 101),
          quoted_status: postRow(id, "reset") },
      ]);
      return postPage([postRow(mode === "duplicates" ? id : idAt(state.now - page), "No news")],
        mode === "repeat" ? "same" : `page-${page}`);
    };
    await news.poll();
    assert.equal(news.read()?.posts, expected, mode);
    assert.equal(requests.length, count, mode);
    assert.equal(notices.size, mode === "duplicates" ? 1 : 0, mode);
    if (mode === "repeat" || mode === "second failure") {
      state.now += postsHour;
      state.posts = () => postPage([]);
      await news.poll();
      assert.equal(requests.at(-1)?.searchParams.get("query"), requests[0]?.searchParams.get("query"), mode);
    }
  }
});

void test("SocialData mentions the right product and leaves account drop notices alone", async context => {
  for (const [id, author, product, text] of [
    ["2137657618319728735", "_mohansolo", "Gemini", "We reset the quotas."],
    ["2065159034869830019", "_anshulr", "Gemini", "The quotas have been reset."],
    [idAt(Date.parse(observedAt)), "thsottiaux", "Codex", "New RESET policy\n"],
    [idAt(Date.parse(observedAt)), "thsottiaux", "Codex", "The next reset may be Friday."],
  ] as const) {
    const time = Number((BigInt(id) >> 22n) + postEpoch);
    const { state, openNews, notices, requests, key, errors, inspect } = await resetPostsFixture(context, time - postsHour);
    const news = openNews();
    await news.poll();
    state.now = time;
    if (product === "Gemini") state.used = 0;
    state.posts = () => postPage([postRow(id, text, author.toUpperCase())]);
    await news.poll();
    assert.equal(notices.size, 1, product);
    assert.match([...notices.keys()][0]!, new RegExp(`^${product.toLowerCase()}:posted:post:`));
    assert.ok([...notices.values()][0]?.startsWith(`@${author} mentioned a reset.`));
    state.now += postsHour;
    state.posts = () => new Response(key, { status: 402 });
    await news.poll();
    assert.equal(news.read()?.posts, "unpaid");
    assert.equal([...notices.values()].some(text => text.startsWith("Codex looks like a reset, no site reports it.")), product === "Gemini");
    assert.ok(!JSON.stringify([news.read(), [...notices], errors, requests, inspect("SELECT * FROM source_status")]).includes(key));
  }
});

void test("SocialData quotes cannot close the notice quotation", async context => {
  const { state, notices, openNews } = await resetPostsFixture(context);
  state.posts = () => postPage([postRow(idAt(state.now), 'Reset: "straight" “curly” „low‟')]);
  await openNews().poll();
  assert.equal([...notices.values()][0]?.split("\n")[1], "“Reset: 'straight' 'curly' 'low'”");
});

void test("SocialData keeps the first reading as the notice cutoff after restart", async context => {
  const { state, notices, requests, openNews } = await resetPostsFixture(context);
  const old = idAt(state.now - 1);
  const first = openNews();
  state.posts = () => postPage([postRow(old)]);
  await first.poll();
  assert.equal(first.read()?.posts, "read");
  assert.deepEqual([...notices], []);
  first.close();
  state.now += postsHour;
  const recent = idAt(state.now - 10_000);
  state.posts = () => postPage([postRow(old), postRow(recent)]);
  await openNews().poll();
  assert.equal(requests[1]?.searchParams.get("query"), requests[0]?.searchParams.get("query"));
  assert.deepEqual([...notices.keys()], [`codex:posted:post:${recent}`]);
});

void test("SocialData falls back to a mention when the tracker withdraws its report", async context => {
  const { state, notices, openNews } = await resetPostsFixture(context);
  const id = idAt(state.now);
  state.allow = false;
  state.watch = id;
  state.posts = () => postPage([postRow(id)]);
  const news = openNews();
  await news.poll();
  assert.deepEqual([...notices], []);
  state.now += postsHour;
  state.watch = null;
  state.allow = true;
  state.posts = () => postPage([]);
  await news.poll();
  assert.equal(notices.size, 1);
  assert.ok([...notices.values()][0]?.startsWith("@thsottiaux mentioned a reset."));
});

async function assertReadableLanding(context: TestContext, withPost: boolean): Promise<void> {
  const { state, notices, openNews } = await resetPostsFixture(context);
  const news = withPost ? openNews() : openNews(undefined);
  await news.poll();
  state.now += postsHour;
  state.landedAt = state.now - 1_000;
  const firstId = idAt(state.landedAt);
  const secondId = idAt(state.landedAt + 1);
  state.siLanded = firstId;
  state.landed = secondId;
  state.posts = () => postPage([postRow(firstId)]);
  await news.poll();
  assert.equal(notices.size, 0);
  state.now += postsHour;
  state.siReadable = false;
  await news.poll();
  assert.equal(news.read()?.si, "unread");
  assert.equal(news.read()?.when, "read");
  assert.deepEqual([...notices.keys()], [`codex:landed:post:${firstId}`]);
  const [notice] = notices.values();
  assert.ok(notice?.startsWith("Codex reset reported."));
  assert.ok(notice.includes(`https://x.com/thsottiaux/status/${secondId}`));
}

void test("WhenAIReset delivers the landing when SI Resets becomes unreadable", async context => {
  await assertReadableLanding(context, false);
});

void test("WhenAIReset landing takes precedence over a readable SocialData mention", async context => {
  await assertReadableLanding(context, true);
});

void test("SocialData joins stored SI numeric aliases and lets landed text update a mention", async context => {
  for (const firstSource of ["si", "posts"] as const) {
    const { state, notices, deliveries, openNews } = await resetPostsFixture(context);
    const id = idAt(state.now);
    const first = openNews();
    if (firstSource === "si") state.watch = id;
    else state.posts = () => postPage([postRow(id)]);
    await first.poll();
    assert.equal(notices.size, 1);
    const incident = [...notices.keys()][0]!;
    first.close();
    state.now += postsHour;
    const second = openNews();
    if (firstSource === "si") state.posts = () => postPage([postRow(id)]);
    else state.landed = id;
    await second.poll();
    assert.deepEqual([...notices.keys()], [incident]);
    assert.match(notices.get(incident)!, firstSource === "si" ? /reset announced/u : /reset reported/u);
    assert.deepEqual(deliveries.map(({ update }) => update), firstSource === "si" ? [false] : [false, "landed"]);
  }
});

void test("a dated announcement and first landing raise the same sent mention", async context => {
  for (const withDrop of [false, true]) {
    const { state, notices, deliveries, openNews } = await resetPostsFixture(context);
    const id = idAt(state.now + 1);
    state.landedAt = state.now + 1;
    state.posts = () => postPage([postRow(id)]);
    const first = openNews();
    await first.poll();
    const key = `codex:posted:post:${id}`;
    assert.match(notices.get(key) ?? "", /mentioned a reset/u);
    if (!withDrop) {
      state.now += postsHour;
      state.watch = id;
      await first.poll();
      assert.match(notices.get(key) ?? "", /^Codex reset announced\./u);
      assert.equal(deliveries.at(-1)?.update, "announced");
      state.now += postsHour;
      state.scheduledFor = new Date(state.now + postsHour).toISOString();
      await first.poll();
      assert.match(notices.get(key) ?? "", /Codex reset announced for .* ET\./u);
      assert.equal(deliveries.at(-1)?.update, true);
    }
    first.close();
    state.now += postsHour;
    state.watch = null;
    state.landed = id;
    if (withDrop) state.used = 0;
    const restarted = openNews();
    await restarted.poll();
    assert.deepEqual([...notices.keys()], [key]);
    assert.match(notices.get(key) ?? "", withDrop ? /^Codex reset landed\./u : /^Codex reset reported\./u);
    assert.equal(deliveries.at(-1)?.update, "landed");
    const count = deliveries.length;
    state.now += postsHour;
    state.landed = null;
    state.watch = id;
    await restarted.poll();
    assert.equal(deliveries.length, count);
  }
});

void test("an undelivered matching post appears only in the account drop notice", async context => {
  for (const order of ["same poll", "post first", "drop first", "old post"] as const) {
    const { state, notices, openNews } = await resetPostsFixture(context);
    const news = openNews();
    await news.poll();
    state.now += postsHour;
    const id = idAt(state.now);
    if (order === "post first" || order === "old post") {
      state.allow = false;
      state.posts = () => postPage([postRow(id)]);
      await news.poll();
      state.now += order === "old post" ? 3 * postsHour : postsHour;
      if (order === "old post") {
        await news.poll();
        state.now += postsHour;
      }
    }
    state.used = 0;
    if (order === "same poll") state.posts = () => postPage([postRow(id)]);
    if (order === "drop first") {
      await news.poll();
      assert.equal(notices.size, 0);
      state.now += postsHour;
      state.posts = () => postPage([postRow(idAt(state.now))]);
    }
    state.allow = true;
    await news.poll();
    if (order === "old post") {
      state.now += postsHour;
      await news.poll();
      assert.equal(notices.size, 2);
      assert.ok([...notices.values()].some(text => text.startsWith("Codex looks like a reset, no site reports it.")));
    } else {
      assert.equal(notices.size, 1, order);
      const [notice] = notices.values();
      assert.match(notice ?? "", /^Codex looks like a reset\.\n@thsottiaux mentioned a reset\./u, order);
      assert.match(notice ?? "", /Account 1: 70% to 0%/u, order);
      assert.doesNotMatch(notice ?? "", /landed|no site reports it/u);
    }
  }
});

void test("a later account line does not raise a previously sent announcement again", async context => {
  const { state, notices, deliveries, inspect, openNews } = await resetPostsFixture(context);
  state.secondUsed = 60;
  const postId = idAt(state.now + postsHour);
  state.posts = () => postPage([postRow(postId)]);
  const news = openNews();
  await news.poll();
  state.now += postsHour;
  state.watch = postId;
  state.scheduledFor = new Date(state.now + 2 * postsHour).toISOString();
  await news.poll();
  assert.equal(deliveries.at(-1)?.update, "announced");
  state.now += postsHour;
  state.used = 0;
  state.measuredAt = state.now - postsHour;
  const [key] = notices.keys();
  inspect(`UPDATE reset_incidents SET state = json_set(state, '$.drops', json_array(json_object(
    'id','account','before',70,'after',0,'since',${state.now - postsHour},'measured',${state.now})))
    WHERE key = '${key}' RETURNING key`);
  await news.poll();
  assert.equal(deliveries.at(-1)?.update, "drop");
  assert.match([...notices.values()][0] ?? "", /^Codex looks like a reset\./u);
  news.close();
  state.now += postsHour;
  state.used = 70;
  state.secondUsed = 0;
  state.measuredAt = undefined;
  await openNews().poll();
  assert.equal(deliveries.at(-1)?.update, true);
  assert.equal(notices.size, 1);
  assert.match([...notices.values()][0] ?? "", /Account 2: 60% to 0%/u);
});

void test("an expired reset incident cannot swallow a new measured drop", async context => {
  const { state, notices, openNews } = await resetPostsFixture(context);
  state.refreshHours = 72;
  const postId = idAt(state.now);
  state.posts = () => postPage([postRow(postId)]);
  const news = openNews();
  await news.poll();
  assert.equal(notices.size, 1);

  state.now += 49 * postsHour;
  state.posts = () => postPage([]);
  state.used = 0;
  await news.poll();
  state.now += postsHour;
  await news.poll();
  assert.equal(notices.size, 2);
  assert.ok([...notices.values()].some(text => /no site reports it[.]/u.test(text) && /Account 1: 70% to 0%/u.test(text)));
});

void test("a confirmed drop keeps its tracker source when an announcement gains a date", async context => {
  const { state, notices, deliveries, openNews, inspect } = await resetPostsFixture(context);
  const news = openNews();
  await news.poll();
  state.now += postsHour;
  state.watch = idAt(state.now);
  state.used = 0;
  await news.poll();
  const confirmation = [...notices].find(([, text]) => text.includes("Account 1:"));
  assert.ok(confirmation);
  const [key, text] = confirmation;
  assert.match(text, /Data from SI Resets/u);
  // Restore the announcement alias on a stored confirmation so the dated report updates that incident.
  inspect(`UPDATE reset_incidents SET state = json_set(state, '$.aliases', json_array('codex:announced:${state.watch}'))
    WHERE key = '${key}' RETURNING key`);
  inspect(`DELETE FROM reset_incidents WHERE key = 'codex:announced:${state.watch}' RETURNING key`);
  const count = deliveries.filter(delivery => delivery.id === key).length;
  state.now += postsHour;
  state.scheduledFor = new Date(state.now + postsHour).toISOString();
  await news.poll();
  assert.equal(notices.get(key), text);
  assert.equal(deliveries.filter(delivery => delivery.id === key).length, count);
});

void test("a drop after an interrupted mention uses the pending inbox key", async context => {
  const { state, notices, errors, openNews } = await resetPostsFixture(context);
  const postId = idAt(state.now);
  state.posts = () => postPage([postRow(postId)]);
  state.interrupt = true;
  const first = openNews();
  await first.poll();
  assert.deepEqual(errors, ["Error: Interrupted post"]);
  assert.equal(notices.size, 1);
  const [key] = notices.keys();
  first.close();
  state.interrupt = false;
  state.used = 0;
  state.now += postsHour;
  const restarted = openNews();
  await restarted.poll();
  state.now += postsHour;
  await restarted.poll();
  assert.deepEqual([...notices.keys()], [key]);
  assert.match(notices.get(key!) ?? "", /Account 1: 70% to 0%/u);
});

void test("a sent landing stays the only notice after a 49-hour sample gap", async context => {
  const { state, notices, deliveries, openNews } = await resetPostsFixture(context);
  const news = openNews();
  state.refreshHours = 72;
  await news.poll();
  state.now += postsHour;
  state.landedAt = state.now;
  state.landed = idAt(state.now);
  await news.poll();
  state.now += postsHour;
  state.measuredAt = state.landedAt;
  await news.poll();
  assert.equal(notices.size, 1);
  state.now += 49 * postsHour;
  state.measuredAt = undefined;
  state.used = 0;
  await news.poll();
  state.now += postsHour;
  state.measuredAt = state.landedAt;
  await news.poll();
  assert.equal(deliveries.length, 1);
});

void test("a drop after a sent landing adds account lines without reopening it", async context => {
  const { state, notices, deliveries, openNews } = await resetPostsFixture(context);
  const news = openNews();
  await news.poll();
  state.now += postsHour;
  state.landedAt = state.now;
  state.landed = idAt(state.now);
  await news.poll();
  state.now += postsHour;
  state.measuredAt = state.landedAt;
  await news.poll();
  const [key] = notices.keys();
  assert.ok(key);
  state.measuredAt = undefined;
  state.used = 0;
  state.now += postsHour;
  await news.poll();
  assert.deepEqual([...notices.keys()], [key]);
  assert.match(notices.get(key) ?? "", /Account 1: 70% to 0%/u);
  assert.equal(deliveries.at(-1)?.update, true);
});

void test("identical landing text still records the stronger report", async context => {
  const { state, notices, deliveries, inspect, openNews } = await resetPostsFixture(context);
  const news = openNews();
  await news.poll();
  state.now += postsHour;
  state.watch = idAt(state.now);
  state.posts = () => postPage([postRow(state.watch!)]);
  await news.poll();
  const [key] = notices.keys();
  assert.ok(key);
  state.now += postsHour;
  state.landed = state.watch;
  state.landedAt = state.now;
  // Model a saved announcement whose rendered text already matches the landing.
  inspect(`UPDATE reset_incidents SET state = json_set(state, '$.delivered.text',
    'Codex reset reported.' || char(10) || 'https://x.com/thsottiaux/status/${state.watch}' ||
    char(10) || 'Data from WhenAIReset: https://whenaireset.com/')
    WHERE key = '${key}' RETURNING key`);
  state.posts = () => postPage([postRow(state.watch!)]);
  await news.poll();
  assert.equal(deliveries.length, 1);
  assert.equal(inspect(`SELECT json_extract(state, '$.strongestSent') AS strength FROM reset_incidents
    WHERE key = '${key}'`)[0]?.strength, 3);
  state.used = 0;
  state.now += postsHour;
  await news.poll();
  assert.equal(deliveries.at(-1)?.update, true);
});

void test("an unsent mention with a separate landing survives a matching drop", async context => {
  const { state, notices, inspect, openNews } = await resetPostsFixture(context);
  const news = openNews();
  await news.poll();
  state.now += postsHour;
  const postId = idAt(state.now);
  state.posts = () => postPage([postRow(postId)]);
  state.allow = false;
  await news.poll();
  state.measuredAt = state.now + postsHour;
  state.now += postsHour * 1.5;
  state.used = 0;
  state.landed = postId;
  state.landedAt = state.now;
  state.allow = true;
  await news.poll();
  assert.ok(inspect("SELECT key FROM reset_incidents").some(row => row.key === `codex:posted:post:${postId}`));
  assert.ok(![...notices.values()].some(text => text.startsWith("Codex reset landed.")));
});

void test("a mention read during recovery survives a pending unlisted notice", async context => {
  const { state, notices, openNews } = await resetPostsFixture(context);
  const first = openNews();
  await first.poll();
  state.now += postsHour;
  state.used = 0;
  await first.poll();
  state.now += postsHour;
  state.interrupt = true;
  await first.poll();
  assert.match([...notices.values()][0] ?? "", /no site reports it/u);
  first.close();
  state.now += postsHour;
  state.interrupt = false;
  state.posts = () => postPage([postRow(idAt(state.now))]);
  await openNews().poll();
  assert.ok([...notices.values()].some(text => text.includes("@thsottiaux mentioned a reset.")));
});

void test("SocialData does not take a landed report from its account drop", async context => {
  for (const mentionFirst of [true, false]) {
    const { state, notices, deliveries, openNews } = await resetPostsFixture(context);
    const news = openNews();
    const id = idAt(state.now + 1);
    if (mentionFirst) state.posts = () => postPage([postRow(id)]);
    await news.poll();
    state.used = 0;
    state.now += postsHour;
    await news.poll();
    state.landed = id;
    state.now += postsHour;
    await news.poll();
    assert.equal(notices.size, 1);
    assert.ok([...notices.values()].some(text => text.startsWith("Codex reset landed.")));
    if (!mentionFirst) {
      const before = [...notices];
      const delivered = deliveries.length;
      state.posts = () => postPage([postRow(id)]);
      state.now += postsHour;
      await news.poll();
      assert.deepEqual([...notices], before);
      assert.equal(deliveries.length, delivered);
    }
  }
});

void test("SocialData leaves independently reported announcements and landings in place", async context => {
  const { state, notices, openNews } = await resetPostsFixture(context);
  const news = openNews();
  const id = idAt(state.now);
  state.watch = id;
  await news.poll();
  const announcement = [...notices.keys()][0]!;
  state.now += postsHour + 1;
  state.landed = id;
  await news.poll();
  state.now += postsHour;
  state.posts = () => postPage([postRow(id)]);
  await news.poll();
  const before = [...notices];
  assert.equal(before.length, 2);
  assert.match(notices.get(announcement)!, /reset announced/u);
  state.now += postsHour;
  await news.poll();
  assert.deepEqual([...notices], before);
});

void test("SocialData restores status before polling and discards broken stored readings", async context => {
  const { state, openNews, requests, inspect, errors, directory } = await resetPostsFixture(context, Date.parse(observedAt), true);
  const first = openNews();
  state.posts = () => new Response(null, { status: 402 });
  await first.poll();
  assert.equal(first.read()?.posts, "unpaid");
  first.close();
  inspect("UPDATE source_status SET data = json_remove(data, '$.events') WHERE id = 'posts' RETURNING id");
  const restarted = openNews();
  const restoring = restarted.poll();
  assert.equal(restarted.read()?.posts, "unpaid");
  assert.equal(requests.length, 1);
  await restoring;
  restarted.close();
  inspect(`UPDATE source_status SET data = '{"events":null}' WHERE id = 'posts' RETURNING id`);
  const broken = openNews();
  await broken.poll();
  assert.equal(broken.read()?.posts, "unread");
  assert.equal(inspect("SELECT id FROM source_status WHERE id = 'posts'").length, 0);
  assert.deepEqual(errors, ["Error: Discarded stored SocialData reading"]);

  const unavailable = openNews({ keyPath: join(directory, "posts-key") }, directory);
  await unavailable.poll();
  assert.equal(errors.length, 2);
  assert.doesNotThrow(() => unavailable.read());
});

void test("SocialData reports fixed causes for failed reads without response contents", async context => {
  for (const [failure, expected] of [
    [() => new Response("private response", { status: 503 }), "HTTP 503"],
    [() => new Response("x".repeat(512 * 1024 + 1)), "too large"],
    [() => new Response("private response"), "unreadable answer"],
    [() => { throw new DOMException("private response", "TimeoutError"); }, "timed out"],
  ] as const) {
    const { state, openNews, errors } = await resetPostsFixture(context);
    state.posts = failure;
    await openNews().poll();
    assert.deepEqual(errors, [`Error: SocialData response unread: ${expected}`]);
  }
});
