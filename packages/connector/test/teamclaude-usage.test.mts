import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdtemp, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { test, type TestContext } from "node:test";
import { MODEL_GATEWAY_IMAGES, type AccountPlan } from "@cairn/contract/fleet";
import { nativeHandleIdentity } from "@cairn/host-service";
import type { DockerRunner } from "../src/model-gateway/docker-exec.ts";
import { readPrivateClientKey } from "../src/model-gateway/client-key.ts";
import { createTeamClaudePlanCache, normalizeTeamClaudeUsage, openTeamClaudeUsage, readTeamClaudeStoredPlans } from "../src/uplink/teamclaude-usage.ts";

const signal = new AbortController().signal;
const now = Date.parse("2026-11-22T06:00:00.000Z");
const row = { provider: "anthropic", disabled: false };
const unavailable = { status: "unavailable" };
const observedAt = "2026-11-22T06:00:00.000Z";
const key = "synthetic-proxy-key";

async function peer(context: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  context.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { server, port: address.port };
}

void test("normalizes selected TeamClaude windows and withholds unsafe labels", () => {
  const quota = { unified5h: 0, unified5hReset: now + 1000, unified7d: 1, unifiedStatusSeenAt: now - 1000 };
  const reading = normalizeTeamClaudeUsage({ accounts: [
    { ...row, provider: "codex", name: "Other provider", quota },
    { ...row, name: "Solo 2", quota },
    { ...row, name: "Disabled", disabled: true, quota },
    { ...row, name: "Plus", quota: { ...quota, unified5hSeenAt: now - 2000, unified7dReset: now + 3000, unified7dSeenAt: now - 3000 } },
    ...["masked@invalid", "Alias_01234567-abcd-1234-abcd-0123456789ab_copy", "alias vendor-value", `copy ${key}`, "bad\nlabel"]
      .map((name, index) => ({ ...row, name, accountId: "vendor-value",
        quota: { ...quota, ...(index === 0 ? { unified7dSeenAt: now + 30_001 } : { unified7dReset: "bad" }) } })),
  ] }, now, key);
  const available = (percentUsed: number, resetAt: string | null, measuredAt: string | null) =>
    ({ status: "available", percentUsed, resetAt, measuredAt });
  assert.equal(reading.status, "available");
  const { accounts } = reading;
  const fiveHour = available(0, "2026-11-22T06:00:01.000Z", null);
  assert.deepEqual(accounts.map((account) => [account.displayLabel, account.fiveHour, account.weekly]), [
    ["Disabled", unavailable, unavailable], ["Plus", { ...fiveHour, measuredAt: "2026-11-22T05:59:58.000Z" }, available(100, "2026-11-22T06:00:03.000Z", "2026-11-22T05:59:57.000Z")],
    ["Solo 2", fiveHour, available(100, null, null)], ...Array.from({ length: 5 }, () => [null, fiveHour, unavailable]),
  ]);
  assert.ok(accounts.every((account) => account.provider === "claude" && account.observedAt === observedAt));
  assert.equal(normalizeTeamClaudeUsage({ accounts: Array.from({ length: 257 }, () => row) }, now).status, "unavailable");
  assert.equal(normalizeTeamClaudeUsage({ accounts: [null] }, now).status, "unavailable");
});

void test("requests empty inventories with either auth mode and latches a recovered key refusal", async (context) => {
  const requests: unknown[] = [];
  const { port } = await peer(context, (request, response) => {
    requests.push([request.method, request.url, request.headers["x-api-key"]]);
    response.end('{"accounts":[]}');
  });
  let mode = "current";
  const readKey = () => Promise.resolve(mode === "unsafe" ? { kind: "unusable", reason: "gateway-key-unsafe" } as const
    : { kind: "read", key: mode === "changed" ? "other-key" : key, identity: "same-file" } as const);
  const keyed = { port, keyPath: "configured-key" };
  for (const source of [{ port }, keyed]) {
    const witness = await openTeamClaudeUsage(source, signal, () => now, readKey);
    assert.deepEqual(await witness?.read(signal), { provider: "claude", version: 2, status: "available", observedAt, accounts: [] });
  }
  for (const failure of ["unsafe", "changed"]) {
    const witness = await openTeamClaudeUsage(keyed, signal, () => now, readKey);
    assert.ok(witness);
    mode = failure;
    assert.equal((await witness.read(signal)).status, "unavailable");
    mode = "current";
    assert.equal(await witness.isCurrent(signal), false);
  }
  assert.deepEqual(requests, [["GET", "/teamclaude/status", undefined], ["GET", "/teamclaude/status", key]]);
});

void test("refuses symlinks, loose permissions, replaced files and a mismatched Windows handle", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-teamclaude-"));
  context.after(() => rm(directory, { force: true, recursive: true }));
  const keyPath = join(directory, "key");
  await writeFile(keyPath, key, { mode: 0o600 });
  const reading = { kind: "read", identity: nativeHandleIdentity(await stat(keyPath, { bigint: true })),
    owner: "operator", user: "operator", reparse: false, private: true, realPath: win32.normalize(keyPath) } as const;
  assert.equal((await readPrivateClientKey(keyPath.replaceAll("\\", "/"), signal, "win32", () => Promise.resolve(reading))).kind, "read");
  assert.equal((await readPrivateClientKey(keyPath, signal, "win32", () =>
    Promise.resolve({ ...reading, identity: { ...reading.identity, fileId: "different" } }))).kind, "unusable");
  if (process.platform === "win32") return;
  const source = { port: 1, keyPath };
  const witness = await openTeamClaudeUsage(source, signal);
  await rename(keyPath, join(directory, "previous"));
  await writeFile(keyPath, key, { mode: 0o600 });
  assert.equal(await witness?.isCurrent(signal), false);
  await chmod(keyPath, 0o644);
  assert.equal(await openTeamClaudeUsage(source, signal), undefined);
  await symlink(join(directory, "previous"), join(directory, "link"));
  assert.equal(await openTeamClaudeUsage({ ...source, keyPath: join(directory, "link") }, signal), undefined);
});

void test("returns fixed failures for malformed, oversized, refused and stalled status replies", async (context) => {
  const replies = ["invalid-inventory", "invalid-inventory", "too-large", "authentication-failed", "read-failed"];
  const { port, server } = await peer(context, (_request, response) => {
    switch (replies[0]) {
      case "invalid-inventory": response.end(replies.length === 5 ? "malformed private-body" : Buffer.from([0xff])); break;
      case "too-large": response.write("private-body"); response.end(Buffer.alloc(2 * 1024 * 1024)); break;
      case "authentication-failed": response.writeHead(401).end("private-body"); break;
    }
  });
  const witness = await openTeamClaudeUsage({ port }, signal);
  assert.ok(witness);
  while (replies.length > 1) {
    assert.deepEqual(await witness.read(signal), { provider: "claude", version: 2, status: "unavailable", reason: replies.shift() });
  }
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const arrived = once(server, "request");
  const stalled = witness.read(signal);
  await arrived;
  context.mock.timers.tick(10_000);
  assert.deepEqual(await stalled, { provider: "claude", version: 2, status: "unavailable", reason: replies.shift() });
});

void test("names the state of each TeamClaude account, first match first", () => {
  const error = (code?: unknown) => ({ status: "error",
    errorReason: { code, detail: "synthetic-detail", since: now, remedy: "synthetic-remedy", link: null } });
  const active = { status: "active" };
  const table: [string, Record<string, unknown>, string][] = [
    ["disabled beats an error", { ...error("refresh_rejected"), disabled: true }, "off"],
    ["refresh rejected", error("refresh_rejected"), "sign-in-required"],
    ["credential rejected", error("credential_rejected"), "sign-in-required"],
    ...["verification_required", "account_on_hold", "organization_on_hold", "organization_disabled",
      "restricted_regime_endpoint", "ip_not_in_allowed_range"]
      .map((code): [string, Record<string, unknown>, string] => [code, error(code), "refused"]),
    ["another error code", error("constructor"), "unknown"],
    ["no error code", error(), "unknown"],
    ["null error reason", { status: "error", errorReason: null }, "unknown"],
    ["an error beats a hold", { ...error("new_code"), billingRejectedUntil: "later" }, "unknown"],
    ...["credentialRejectedUntil", "entitlementDeniedUntil", "billingRejectedUntil"].flatMap(
      (field): [string, Record<string, unknown>, string][] => [
        [`${field} string`, { ...active, [field]: "2026-11-22T07:00:00.000Z" }, "refused"],
        [`${field} null`, { ...active, [field]: null }, "active"],
        [`${field} number`, { ...active, [field]: 1 }, "unknown"],
      ]),
    ["a hold beats cordoned", { ...active, billingRejectedUntil: "later", cordoned: true }, "refused"],
    ["cordoned", { ...active, cordoned: true }, "off"],
    ["cordoned false", { ...active, cordoned: false }, "active"],
    ["cordoned other", { ...active, cordoned: "yes" }, "unknown"],
    ["active", active, "active"],
    ["throttled", { status: "throttled" }, "active"],
    ["exhausted", { status: "exhausted" }, "active"],
    ["another status", { status: "toString" }, "unknown"],
    ["no status", {}, "unknown"],
    ["left-out routing fields", { ...active, subscriptionLost: true, pausedUntil: "later", routingFailedUntil: "later" }, "active"],
  ];
  const reading = normalizeTeamClaudeUsage({ accounts: table.map(([, fields], index) => ({ ...row, name: `row ${index}`, ...fields })) }, now);
  assert.equal(reading.status, "available");
  const states = new Map(reading.accounts.map((account) => [account.displayLabel, account.accountState]));
  assert.deepEqual(table.map(([name], index) => [name, states.get(`row ${index}`)]), table.map(([name, , state]) => [name, state]));
  assert.doesNotMatch(JSON.stringify(reading), /synthetic-/u);
});

void test("the Usage page leaves out the switched-off placeholder key and no other account of that name", () => {
  const row = (type: string, disabled: boolean) => ({ provider: "anthropic", name: "cairn-placeholder", type, disabled, status: "active" });
  const reading = normalizeTeamClaudeUsage({ accounts: [row("apikey", true), row("apikey", false), row("oauth", true)] }, Date.now());
  assert.ok(reading.status === "available");
  assert.equal(reading.accounts.length, 2);
});

void test("caches stored Claude plans in background, clears on account changes, backs off failures, skips duplicates, and checks pins", async (context) => {
  let clockNow = now, fallbackCalls = 0;
  let statusAccounts: unknown[] = [{ ...row, name: "Status Max", organizationType: "claude_max", rateLimitTier: "default_claude_max_20x" }];
  const { port } = await peer(context, (_request, response) => { response.end(JSON.stringify({ accounts: statusAccounts })); });
  const max5x = { kind: "priced" as const, id: "claude-max-5x" as const, name: "Max 5x", monthlyDollars: 100 };
  const team = { kind: "unpriced" as const, name: "Team" as const };
  const diagnostics: string[] = [];
  let pending = Promise.withResolvers<ReadonlyMap<string, AccountPlan> | undefined>();
  const settle = async (value: ReadonlyMap<string, AccountPlan> | undefined, fail?: Error) => {
    if (fail) pending.reject(fail); else pending.resolve(value);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  };
  const planCache = createTeamClaudePlanCache(() => { fallbackCalls += 1; pending = Promise.withResolvers(); return pending.promise; }, (message) => diagnostics.push(message));
  const witness = await openTeamClaudeUsage({ port }, signal, () => clockNow, undefined, planCache);
  assert.ok(witness);
  assert.equal((await witness.read(signal)).status, "available");
  assert.equal(fallbackCalls, 0);
  // Duplicate names over two polls never trigger a background read.
  statusAccounts = [{ ...row, id: "d1", name: "Dup" }, { ...row, id: "d2", name: "Dup" }];
  await witness.read(signal);
  clockNow += 2 * 60_000;
  await witness.read(signal);
  assert.equal(fallbackCalls, 0);
  // Slow plan read: figures arrive immediately while read is still open; next poll shows plan after settle.
  statusAccounts = [{ ...row, id: "a1", name: "Stored 5x" }];
  const whileOpen = await witness.read(signal);
  assert.deepEqual([whileOpen.status, fallbackCalls, whileOpen.status === "available" && whileOpen.accounts[0]?.plan], ["available", 1, { kind: "unknown" }]);
  await settle(new Map<string, AccountPlan>([["Stored 5x", max5x]]));
  const loaded = await witness.read(signal);
  assert.deepEqual([loaded.status, fallbackCalls, loaded.status === "available" && loaded.accounts[0]?.plan], ["available", 1, max5x]);
  // Reopening within 10 minutes keeps the cache.
  clockNow += 2 * 60_000;
  assert.equal((await (await openTeamClaudeUsage({ port }, signal, () => clockNow, undefined, planCache))?.read(signal))?.status, "available");
  assert.equal(fallbackCalls, 1);
  // Rename onto stored name clears cache and drops any in-flight read started before the change.
  clockNow += 11 * 60_000;
  await witness.read(signal);
  const staleRead = pending;
  statusAccounts = [{ ...row, id: "a2", name: "Stored 5x" }];
  const afterRename = await witness.read(signal);
  staleRead.resolve(new Map<string, AccountPlan>([["Stored 5x", max5x]]));
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  assert.deepEqual([afterRename.status === "available" && afterRename.accounts[0]?.plan, (await witness.read(signal)).status, fallbackCalls], [{ kind: "unknown" }, "available", 3]);
  await settle(new Map<string, AccountPlan>([["Stored 5x", team]]));
  // Failed read (undefined or reject) backs off for 10m and emits onDiagnostic once until a success resets it.
  clockNow += 11 * 60_000;
  await witness.read(signal);
  await settle(undefined);
  clockNow += 2 * 60_000;
  await witness.read(signal);
  assert.deepEqual([fallbackCalls, diagnostics.length, diagnostics[0]?.includes("Stored 5x")], [4, 1, false]);
  clockNow += 11 * 60_000;
  await witness.read(signal);
  await settle(undefined, new Error("boom"));
  assert.equal(diagnostics.length, 1);
  clockNow += 11 * 60_000;
  await witness.read(signal);
  await settle(new Map<string, AccountPlan>([["Stored 5x", max5x]]));
  clockNow += 11 * 60_000;
  await witness.read(signal);
  await settle(undefined);
  assert.equal(diagnostics.length, 2);
  const containerId = "a".repeat(64);
  const dockerFor = (digest: string): DockerRunner => (args) => Promise.resolve({ exitCode: 0, stdout: args[0] === "container" ? `${containerId} true sha256:img`
    : args[0] === "image" ? JSON.stringify([digest]) : JSON.stringify({ rows: [
      { name: "Solo", organizationType: "claude_max", rateLimitTier: "default_claude_max_5x" },
      { name: "Same", organizationType: "claude_max", rateLimitTier: "default_claude_max_20x" },
      { name: "Same", organizationType: "claude_max", rateLimitTier: "default_claude_max_5x" },
    ] }) });
  const plans = await readTeamClaudeStoredPlans(dockerFor(MODEL_GATEWAY_IMAGES.claude.repoDigest), signal);
  assert.deepEqual([plans?.get("Solo"), plans?.has("Same"), await readTeamClaudeStoredPlans(dockerFor(MODEL_GATEWAY_IMAGES.codex.repoDigest), signal)], [max5x, false, undefined]);
});
