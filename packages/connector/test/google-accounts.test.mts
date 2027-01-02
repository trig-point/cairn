import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ProviderAccountsResult } from "@cairn/contract";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { CliproxyReadError, type CliproxyManagement } from "@cairn/host-service/cliproxy-management";
import { parseGoogleQuota } from "@cairn/host-service/cliproxy-google-quota";
import { createGoogleAccounts, refusingSignIn } from "../src/uplink/google-accounts.ts";
import { writeFileDurably } from "../src/durable-write.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

// Put together from parts, so that the secret scan has nothing to match.
const CODE = ["made", "up", "code", "Zq9vKxWm4tRcJd2w"].join("-");
const ADDRESS = ["made-up", "example.invalid"].join("@");
const FILE = `antigravity-${ADDRESS}.json`;

type Entry = Record<string, unknown>;
const google = (extra: Entry = {}): Entry => ({ provider: "antigravity", name: FILE, status: "active", email: ADDRESS, path: "/data/auth/made-up", updated_at: "1", ...extra });
const geminiKey: Entry = { provider: "gemini", name: "made-up-raw-key", status: "active" };
const reasonOf = (result: ProviderAccountsResult) => result.status === "unavailable" ? result.reason : result.status;
const signal = () => AbortSignal.timeout(CONNECTOR_TEST_HANG_CEILING_MS);

const ASKED = "2026-12-28T12:00:00.000Z";
const RESET = "2026-12-28T17:00:00Z";
const WINDOWS = { fiveHour: { bucketId: "made-up-five", window: "made-up-5h" }, weekly: { bucketId: "made-up-week", window: "made-up-7d" } };
const bucket = (name: "fiveHour" | "weekly", extra: Entry = {}): Entry => ({ ...WINDOWS[name], remainingFraction: 0.75, resetTime: RESET, ...extra });
/** The balancer's answer around Google's own. */
const quota = (buckets: Entry[] = [bucket("fiveHour"), bucket("weekly")], status = 200) =>
  ({ status: 200, body: JSON.stringify({ status_code: status, body: JSON.stringify({ groups: [{ buckets }] }) }) });
const askable = (name: string, extra: Entry = {}): Entry => google({ name, auth_index: `made-up-index-${name}`, project_id: `made-up-project-${name}`,
  disabled: false, requires_sign_in: false, quota_blocked: false, ...extra });
const read = (percentUsed: number, after: "refused" | "stopped" | null = null, measuredAt = ASKED) =>
  ({ status: "read", percentUsed, resetAt: "2026-12-28T17:00:00.000Z", measuredAt, after });
const none = (reason: string) => ({ status: "unavailable", reason });
const both = (window: unknown) => ({ fiveHour: window, weekly: window });

async function limitsRig(context: TestContext, files: Entry[] = [askable("a"), askable("b")]) {
  const folder = await mkdtemp(join(tmpdir(), "cairn-google-limits-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, "google-limits.json");
  const rig = balancer(files, path);
  const limits = async (ask = true, port = rig.port) => {
    const result = await port.usage(signal(), ask);
    assert.ok(result.status === "usage" && result.accounts.status === "read", JSON.stringify(result));
    return result.accounts.rows.map((row) => row.limits);
  };
  return { ...rig, path, folder, limits };
}

/** A balancer in memory: what it lists, how it answers a paste and what each status read says. */
function balancer(held: Entry[] = [geminiKey], limitsPath?: string) {
  const world = {
    files: held, models: {} as Record<string, readonly string[]>, keys: [] as string[], callback: 200 as number | "lost", statuses: [{ status: "ok" }] as Entry[], saves: google(),
    cancel: 200, wall: Date.parse(ASKED), containerId: "c".repeat(64), startedAt: "2026-12-28T10:00:00.000000001Z",
    liveStartedAt: undefined as string | undefined, onCredentials: undefined as (() => Promise<void> | void) | undefined,
    failWrite: false, asks: [] as Parameters<CliproxyManagement>[0][], resets: [] as Parameters<CliproxyManagement>[0][], resetStatus: 200 as number | "throw",
    google: (): { status: number; body: string } | Promise<{ status: number; body: string }> => quota(), stopped: false, openError: undefined as Error | undefined, keyUsage: 200, now: 0, asked: null as string | null, sent: [] as unknown[], calls: [] as string[], logged: [] as string[], state: "made-up-state-1",
  };
  const modelsReply = (requestPath: string) => {
    const modelIds = world.models[new URLSearchParams(requestPath.split("?")[1]).get("name") ?? ""];
    return modelIds === undefined ? { status: 500, body: "{}" } : { status: 200, body: JSON.stringify({ models: modelIds.map((id) => ({ id })) }) };
  };
  let links = 0;
  const handleReset = (request: Parameters<CliproxyManagement>[0]) => {
    world.resets.push(request);
    if (world.resetStatus === "throw") throw new Error("made-up reset failure");
    if (world.resetStatus === 200) {
      const index = "body" in request ? (request.body as { auth_index: string }).auth_index : undefined;
      world.files = world.files.map(file => file.auth_index === index ? { ...file, quota_blocked: false, cooldowns: [] } : file);
    }
    return { status: world.resetStatus, body: "{}" };
  };
  const handleCallback = (request: Parameters<CliproxyManagement>[0]) => {
    assert.ok(request.method === "POST" && request.path === "/oauth/callback");
    world.sent.push(request.body);
    if (world.callback === "lost") throw new Error("lost");
    if (world.callback === 200 && world.statuses[0]!.status !== "error") world.files = [...world.files.filter((file) => file.name !== world.saves.name), world.saves];
    return { status: world.callback, body: "{}" };
  };
  const handleOAuthUrl = (requestPath: string) => {
    links += 1;
    world.asked = new URLSearchParams(requestPath.split("?")[1]).get("name");
    world.state = `made-up-state-${links}`;
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({ redirect_uri: "http://localhost:51121/oauth-callback", scope: "https://www.googleapis.com/auth/cloud-platform", state: world.state }).toString();
    return { status: 200, body: JSON.stringify({ status: "ok", url: url.href, state: world.state }) };
  };
  const answer = async (request: Parameters<CliproxyManagement>[0]) => {
    const path = request.path.split("?")[0]!;
    world.calls.push(`${request.method} ${path}`);
    if (path === "/requests/api-call") {
      if ("target" in request && world.liveStartedAt !== undefined && request.startedAt !== world.liveStartedAt) {
        throw new CliproxyReadError("CLIProxyAPI container identity could not be verified.", "container-identity-mismatch");
      }
      world.asks.push(request);
      return await world.google();
    }
    const ok = (body: unknown, status = 200) => ({ status, body: JSON.stringify(body) });
    if (path === "/credentials" && request.method === "GET") { await world.onCredentials?.(); return ok({ files: world.files }); }
    if (path === "/credentials/models" && request.method === "GET") return modelsReply(request.path);
    if (path === "/observability/usage/api-keys") return ok({}, world.keyUsage);
    if (path === "/config/api-keys/gemini") {
      const entries = world.keys.map((key) => ({ name: `cairn-${machineSecretHash(key)}`, priority: 0, "proxy-url": "direct", "request-retry": 0, models: [{ name: "gemini-helium" }], keys: [{ "api-key": key }] }));
      return { status: 200, etag: `"${"a".repeat(64)}"`, body: JSON.stringify(entries) };
    }
    if (path === "/credentials") { world.files = world.files.filter((file) => file.name !== new URLSearchParams(request.path.split("?")[1]).get("name")); return ok({ status: "ok" }); }
    if (path === "/oauth/auth-url") return handleOAuthUrl(request.path);
    if (path === "/oauth/session") return ok({}, world.cancel);
    if (path === "/oauth/status") return ok(world.statuses.length > 1 ? world.statuses.shift() : world.statuses[0]);
    if (path === "/routing/cooldown/reset" && request.method === "POST") return handleReset(request);
    return handleCallback(request);
  };
  const manage: CliproxyManagement = (request) => answer(request);
  const makePort = () => createGoogleAccounts({ open: () => world.openError !== undefined ? Promise.reject(world.openError) : world.stopped ? Promise.reject(new Error("stopped"))
    : Promise.resolve(Object.assign(manage, { instance: { containerId: world.containerId, startedAt: world.startedAt } })),
    onDiagnostic: (message) => world.logged.push(message), now: () => world.wall,
    ...(limitsPath === undefined ? {} : { limits: { path: limitsPath, windows: WINDOWS,
      write: (file, contents, mode) => world.failWrite ? { written: false, error: "made-up" } : writeFileDurably(file, contents, mode) } }),
    clock: () => world.now, pause: () => { world.now += 5_000; return Promise.resolve(); } });
  const port = makePort();
  const rows = async () => {
    const result = await port.list(signal());
    assert.ok(result.status === "available");
    return result.accounts;
  };
  const start = async () => {
    const link = await port.signIn({ balancer: "gemini", op: "add" }, signal());
    assert.ok(link.status === "link", JSON.stringify(link));
    return link;
  };
  const pasted = (fields: Record<string, string> = { code: CODE }, state = world.state) =>
    `http://localhost:51121/oauth-callback?${new URLSearchParams({ state, ...fields }).toString()}`;
  const paste = (attemptId: string, code = pasted()) => port.signIn({ balancer: "gemini", op: "sign-in-code", attemptId, code }, signal());
  return { world, port, reopen: makePort, rows, start, pasted, paste };
}

void test("a Google account is signed in by a pasted address, listed alone under a fixed label, and removed", async () => {
  const rig = balancer();
  assert.deepEqual(await rig.rows(), []);
  const link = await rig.start();
  const done = await rig.paste(link.attemptId);
  const listed = await rig.rows();
  assert.deepEqual(done, { status: "done", handle: listed[0]!.handle });
  assert.deepEqual(listed.map((row) => [row.displayLabel, row.accountState]), [["Google account", "active"]]);
  assert.deepEqual(rig.world.sent, [{ provider: "antigravity", state: rig.world.state, code: CODE }]);
  const out = JSON.stringify([link, done, listed, rig.world.logged]);
  assert.equal([CODE, ADDRESS, "/data/auth", "made-up-raw-key"].some((secret) => out.includes(secret)), false);
  assert.deepEqual(await rig.port.write({ balancer: "gemini", op: "remove", handle: listed[0]!.handle }, signal()), { status: "done" });
  assert.deepEqual(await rig.rows(), []);
  assert.equal(rig.world.logged.some((line) => line.includes("list ended")), false, "a list that works is not logged");
});

void test("paused model families follow each account's offered models and real cooldown end", async (context) => {
  const shortReset = "2027-01-01T12:10:00.000Z";
  const neonEnd = "2027-01-03T00:23:00.000Z";
  const first = google({
    name: "antigravity-first", quota_blocked: true, disabled: false, requires_sign_in: false,
    next_retry_after: shortReset,
    cooldowns: [
      { scope: "model", model_key: "gemini-4-neon-high", reason: "quota", retry_at: neonEnd, remaining_seconds: 147_120 },
      { scope: "model", model_key: "gemini-helium-low", reason: "quota", retry_at: neonEnd, remaining_seconds: 147_120 },
    ],
  });
  const second = google({ name: "antigravity-second", quota_blocked: false, disabled: false, requires_sign_in: false });
  const rig = balancer([first, second]);
  rig.world.wall = Date.parse("2027-01-01T07:31:00.000Z");
  rig.world.models = {
    "antigravity-first": ["gemini-4-neon-high", "gemini-helium-high", "gemini-helium-low"],
    "antigravity-second": ["gemini-helium-high"],
  };
  const blocked = await rig.port.usage(signal());
  assert.ok(blocked.status === "usage" && blocked.accounts.status === "read");
  assert.equal(blocked.accounts.rows[0]?.state, "paused");
  assert.equal(blocked.accounts.rows[0]?.pausedUntil, neonEnd);
  assert.deepEqual(blocked.pausedModels, [{ family: "neon", until: neonEnd }]);
  assert.doesNotMatch(JSON.stringify(blocked), /antigravity-/u);

  rig.world.models["antigravity-second"] = ["gemini-4-neon-high", "gemini-helium-high"];
  const served = await rig.port.usage(signal());
  assert.ok(served.status === "usage");
  assert.equal(served.pausedModels, undefined);

  delete rig.world.models["antigravity-second"];
  const unread = await rig.port.usage(signal());
  assert.ok(unread.status === "usage");
  assert.equal(unread.pausedModels, undefined);
  assert.ok(rig.world.logged.includes("provider accounts: gemini models not read: http-server-error"));
  assert.doesNotMatch(rig.world.logged.join("\n"), /antigravity-/u);

  const heliumOnly = balancer([
    google({ name: "antigravity-one", quota_blocked: false, disabled: false, requires_sign_in: false,
      cooldowns: [{ scope: "model", model_key: "gemini-helium-low", reason: "quota", retry_at: neonEnd, remaining_seconds: 147_120 }] }),
    google({ name: "antigravity-two", status: "error", quota_blocked: false, disabled: false, requires_sign_in: false }),
  ]);
  heliumOnly.world.wall = Date.parse("2027-01-01T07:31:00.000Z");
  heliumOnly.world.models = {
    "antigravity-one": ["gemini-helium", "gemini-helium-low", "gemini-helium-high", "gemini-helium-tiered-high"],
    "antigravity-two": ["gemini-4-neon-high"],
  };
  const variant = await heliumOnly.port.usage(signal());
  assert.ok(variant.status === "usage");
  assert.deepEqual(variant.pausedModels, [{ family: "helium", until: neonEnd }]);

  heliumOnly.world.models["antigravity-two"] = ["gemini-helium-high"];
  const withErrorAccount = await heliumOnly.port.usage(signal());
  assert.ok(withErrorAccount.status === "usage");
  assert.equal(withErrorAccount.pausedModels, undefined);

  heliumOnly.world.models["antigravity-two"] = ["gemini-4-neon-high"];
  heliumOnly.world.onCredentials = () => { heliumOnly.world.now += 26_000; };
  const outOfTime = await heliumOnly.port.usage(signal());
  assert.ok(outOfTime.status === "usage");
  assert.equal(outOfTime.pausedModels, undefined);
  assert.ok(heliumOnly.world.logged.includes("provider accounts: gemini models not read: time-budget"));
  assert.doesNotMatch(heliumOnly.world.logged.join("\n"), /antigravity-/u);

  const nonQuotaEnd = "2027-01-04T00:00:00.000Z";
  const nonQuotaRig = balancer([google({
    name: "antigravity-one", quota_blocked: true, disabled: false, requires_sign_in: false, next_retry_after: shortReset,
    cooldowns: [
      { scope: "model", model_key: "gemini-4-neon-high", reason: "transient_error", retry_at: nonQuotaEnd, remaining_seconds: 230_000 },
      { scope: "model", model_key: "gemini-helium-low", reason: "quota", retry_at: neonEnd, remaining_seconds: 147_120 },
    ],
  })]);
  nonQuotaRig.world.wall = Date.parse("2027-01-01T07:31:00.000Z");
  nonQuotaRig.world.models = { "antigravity-one": ["gemini-4-neon-high", "gemini-4-neon-low", "gemini-helium-low"] };
  const partialNonQuota = await nonQuotaRig.port.usage(signal());
  assert.ok(partialNonQuota.status === "usage" && partialNonQuota.accounts.status === "read");
  assert.equal(partialNonQuota.accounts.rows[0]?.pausedUntil, neonEnd);
  assert.deepEqual(partialNonQuota.pausedModels, [{ family: "helium", until: neonEnd }]);
  nonQuotaRig.world.files = [google({
    name: "antigravity-one", quota_blocked: false, disabled: false, requires_sign_in: false,
    cooldowns: [
      { scope: "model", model_key: "gemini-4-neon-high", reason: "transient_error", retry_at: neonEnd, remaining_seconds: 147_120 },
      { scope: "model", model_key: "gemini-4-neon-low", reason: "transient_error", retry_at: nonQuotaEnd, remaining_seconds: 230_000 },
    ],
  })];
  const allNonQuota = await nonQuotaRig.port.usage(signal());
  assert.ok(allNonQuota.status === "usage");
  assert.deepEqual(allNonQuota.pausedModels, [{ family: "neon", until: nonQuotaEnd }]);

  const ordered = await limitsRig(context, [askable("antigravity-one", {
    quota_blocked: true, next_retry_after: shortReset,
    cooldowns: [{ scope: "model", model_key: "gemini-4-neon-high", reason: "quota", retry_at: neonEnd, remaining_seconds: 147_120 }],
  })]);
  ordered.world.wall = Date.parse("2027-01-01T07:31:00.000Z");
  ordered.world.models = { "antigravity-one": ["gemini-4-neon-high"] };
  await ordered.limits(true);
  const limitIndex = ordered.world.calls.indexOf("POST /requests/api-call");
  const modelsIndex = ordered.world.calls.indexOf("GET /credentials/models");
  assert.ok(limitIndex >= 0 && modelsIndex > limitIndex, ordered.world.calls.join(", "));
});

void test("each Google account state reads as its row state", async () => {
  const states: [Entry, string][] = [
    [{}, "active"], [{ quota_blocked: true, status: "error" }, "active"], [{ requires_sign_in: true, status: "error" }, "sign-in-required"],
    [{ tos_appeal_url: "made-up", disabled: true }, "refused"], [{ status: "error", status_message: "403 TOS_VIOLATION" }, "refused"],
    [{ disabled: true }, "off"], [{ status: "error" }, "unknown"], [{ tos_appeal_url: "" }, "active"],
  ];
  for (const [fields, state] of states) assert.equal((await balancer([google(fields)]).rows())[0]!.accountState, state, JSON.stringify(fields));
});

void test("a quota pause reaches the Settings account until it ends, and the usage reading says the same", async () => {
  const paused = { quota_blocked: true, disabled: false, requires_sign_in: false, status: "error" };
  const later = "2100-01-02T20:10:00.000Z";
  for (const [label, fields, pause, state] of [
    ["with a time", { ...paused, next_retry_after: later }, { until: later }, "paused"],
    ["with no time", paused, { until: null }, "paused"],
    ["over", { ...paused, next_retry_after: "2000-01-01T00:00:00.000Z" }, undefined, "active"],
    ["turned off", { ...paused, disabled: true, next_retry_after: later }, undefined, "off"],
  ] as const) {
    const rig = balancer([google(fields)]);
    assert.deepEqual((await rig.rows())[0]!.pause, pause, label);
    const usage = await rig.port.usage(signal());
    assert.ok(usage.status === "usage" && usage.accounts.status === "read", label);
    assert.deepEqual(usage.accounts.rows.map((row) => [row.state, row.pausedUntil]), [[state, pause?.until ?? null]], label);
  }
});

void test("a pasted address that is not this sign-in's callback is refused and nothing is sent", async () => {
  const rig = balancer();
  const { attemptId } = await rig.start();
  const good = rig.pasted();
  for (const code of [
    "not an address", good.replace("localhost", "127.0.0.1"), good.replace("51121", "51122"), good.replace("oauth-callback", "callback"),
    good.replace("http:", "https:"), `${good}#x`, `${good}&state=${rig.world.state}`, rig.pasted({ code: CODE }, "another-state"),
    rig.pasted({ code: CODE, error: "access_denied" }), rig.pasted({ code: "" }), rig.pasted({}), `${good}&code=second`,
  ]) assert.equal(reasonOf(await rig.paste(attemptId, code)), "paste-refused", code.replaceAll(CODE, ""));
  assert.deepEqual(rig.world.sent, []);
  assert.equal(reasonOf(await rig.paste(attemptId, `${good}&scope=a&authuser=0`)), "done");
});

void test("what the balancer answers to a paste decides what the page is told, and a code is never sent twice", async () => {
  for (const [callback, waited, told] of [
    [404, 0, "sign-in-expired"], [409, 0, "unconfirmed"], [409, 300_000, "sign-in-expired"], [400, 0, "unconfirmed"], [500, 0, "unconfirmed"],
    ["lost", 0, "unconfirmed"],
  ] as const) {
    const rig = balancer();
    const { attemptId } = await rig.start();
    rig.world.callback = callback;
    rig.world.now += waited;
    assert.equal(reasonOf(await rig.paste(attemptId)), told, String(callback));
    rig.world.stopped = true;
    assert.equal(reasonOf(await rig.paste(attemptId)), "unconfirmed");
    assert.equal(rig.world.sent.length, 1);
  }
  assert.equal(reasonOf(await balancer().paste("x".repeat(22))), "sign-in-expired", "a restart before the paste forgot the link");
});

void test("a sign-in is done only when the balancer ends it well and the account is new or changed", async () => {
  for (const [statuses, saves, told] of [
    [[{ status: "wait" }, { status: "ok" }], google(), "done"],
    [[{ status: "error", error: "Authentication failed" }], google(), "sign-in-denied"],
    [[{ status: "error", error: "Failed to exchange token" }], google(), "sign-in-failed"],
    [[{ status: "error", error: "OAuth flow timed out" }], google(), "sign-in-expired"],
    [[{ status: "error", error: "Authenticated account does not match target credential" }], google(), "wrong-account"],
    [[{ status: "wait" }], google(), "unconfirmed"],
    [[{ status: "ok" }], google({ disabled: true }), "unconfirmed"],
  ] as const) {
    const rig = balancer();
    const { attemptId } = await rig.start();
    Object.assign(rig.world, { statuses: [...statuses], saves });
    assert.equal(reasonOf(await rig.paste(attemptId)), told, JSON.stringify(statuses));
  }
  const unchanged = balancer([google()]);
  const { attemptId } = await unchanged.start();
  assert.equal(reasonOf(await unchanged.paste(attemptId)), "unconfirmed", "ok with the list as it was is no proof");
});

void test("signing in again names the account, another one is refused, and two changes name none", async () => {
  const rig = balancer([google()]);
  const [row] = await rig.rows();
  const again = async (end: Entry, saves: Entry) => {
    const link = await rig.port.signIn({ balancer: "gemini", op: "sign-in", handle: row!.handle }, signal());
    assert.ok(link.status === "link");
    Object.assign(rig.world, { statuses: [end], saves });
    return reasonOf(await rig.paste(link.attemptId));
  };
  assert.equal(await again({ status: "error", error: "Authenticated account does not match target credential" }, google()), "wrong-account");
  assert.equal(rig.world.asked, FILE);
  assert.equal(await again({ status: "ok" }, google({ updated_at: "2" })), "done");
  // A token refresh touches the held account while a second one arrives, active or not.
  for (const [stamp, extra] of [["3", {}], ["4", { disabled: true }]] as const) {
    const fresh = balancer([google()]);
    const added = await fresh.start();
    Object.assign(fresh.world, { saves: google({ name: "made-up-second.json", ...extra }) });
    fresh.world.files = [google({ updated_at: stamp })];
    assert.equal(reasonOf(await fresh.paste(added.attemptId)), "unconfirmed", stamp);
  }
});

void test("a stopped balancer reads as failed with its reason in the log", async () => {
  const logged: string[] = [];
  const port = createGoogleAccounts({ open: () => Promise.reject(new CliproxyReadError("stopped", "container-stopped")), onDiagnostic: (message) => logged.push(message) });
  assert.equal(reasonOf(await port.list(signal())), "read-failed");
  assert.ok(logged.some((line) => line.includes("(container-stopped)")));
});

void test("a gateway machine without the Gemini balancer says the gateway leaves it out", async () => {
  const port = createGoogleAccounts({ open: () => Promise.resolve(undefined), onDiagnostic: () => undefined });
  assert.equal(reasonOf(await port.list(signal())), "not-in-gateway");
});

void test("no sign-in starts or takes its paste while a Gemini key is in the pool", async () => {
  const held = balancer();
  held.world.keys = [["made", "up", "google", "value", "0123"].join("-")];
  assert.equal(reasonOf(await held.port.signIn({ balancer: "gemini", op: "add" }, signal())), "key-present");
  assert.equal(held.world.calls.includes("GET /oauth/auth-url"), false);
  const added = balancer();
  const { attemptId } = await added.start();
  added.world.keys = [["made", "up", "google", "value", "0123"].join("-")];
  assert.equal(reasonOf(await added.paste(attemptId)), "key-present");
  assert.deepEqual(added.world.sent, []);
});

void test("a new start cancels the old link even when the cancel fails, and a running step answers busy", async () => {
  const rig = balancer();
  const first = await rig.start();
  rig.world.cancel = 500;
  const second = await rig.start();
  assert.ok(rig.world.calls.includes("DELETE /oauth/session"));
  assert.ok(rig.world.logged.includes("provider accounts: gemini cancel refused (HTTP 500)"));
  assert.equal(reasonOf(await rig.paste(first.attemptId)), "sign-in-expired");
  const running = rig.paste(second.attemptId);
  assert.equal(reasonOf(await rig.paste(second.attemptId)), "busy");
  assert.equal(reasonOf(await running), "done");
});

void test("a link that cannot keep a code private takes no sign-in", async () => {
  const rig = balancer();
  assert.equal(reasonOf(await refusingSignIn(rig.port).signIn({ balancer: "gemini", op: "add" }, signal())), "unsafe-link");
  assert.deepEqual(rig.world.calls, []);
});

void test("the usage read sends counts and states and none of the balancer's nine identifying fields", async () => {
  const hidden = ["name", "id", "label", "email", "account", "project_id", "path", "status_message", "auth_index"];
  const entry = google(Object.fromEntries(hidden.map((field) => [field, `made-up-${field}`])));
  const counted = { success: 3, failed: 1, recent_requests: Array.from({ length: 20 }, () => ({ time: "10:00-10:10", success: 0, failed: 0 })) };
  const rig = balancer([{ ...entry, ...counted, disabled: false, requires_sign_in: false, quota_blocked: false }, geminiKey]);
  rig.world.keys = ["made-up-pool-key"];
  const result = await rig.port.usage(signal());
  assert.ok(result.status === "usage");
  assert.equal(result.keys.status === "read" && result.keys.rows.length, 1);
  assert.deepEqual(result.accounts, { status: "read", rows: [{ state: "active", pausedUntil: null,
    counts: { success: 3, failed: 1, recent: { success: 0, failed: 0 } } }] });
  assert.doesNotMatch(JSON.stringify([result, rig.world.logged]), /made-up/u);
  assert.deepEqual(rig.world.calls.filter((call) => !call.startsWith("GET ")), [], "the read changes nothing");
});

void test("a failed half of the usage read is logged and named, and a stopped balancer says so", async () => {
  const rig = balancer([]);
  rig.world.keys = ["made-up-pool-key"];
  rig.world.keyUsage = 503;
  await rig.port.usage(signal());
  assert.deepEqual(rig.world.logged, ["provider accounts: gemini usage keys not read: http-server-error"]);
  rig.world.openError = new CliproxyReadError("made-up", "container-stopped");
  const failed = { status: "not-read", reason: "container-stopped" };
  assert.deepEqual(await rig.port.usage(signal()), { status: "usage", accounts: failed, keys: failed });
});

void test("the Google accounts keep one order, whatever order the balancer lists them in", async () => {
  const first = google({ name: "antigravity-a", disabled: true, requires_sign_in: false, quota_blocked: false });
  const second = google({ name: "antigravity-b", disabled: false, requires_sign_in: true, quota_blocked: false });
  for (const files of [[first, second], [second, first]]) {
    const rig = balancer(files);
    const result = await rig.port.usage(signal());
    assert.ok(result.status === "usage" && result.accounts.status === "read");
    assert.deepEqual(result.accounts.rows.map((row) => row.state), ["off", "sign-in-required"]);
    assert.deepEqual((await rig.rows()).map((row) => row.accountState), ["off", "sign-in-required"]);
  }
});

void test("an account's two windows are asked with its own index and project, and no more than every 30 minutes", async (context) => {
  const { world, limits } = await limitsRig(context, [askable("a")]);
  assert.deepEqual(await limits(false), [undefined], "without the permission nothing is asked");
  assert.equal(world.asks.length, 0);
  assert.deepEqual(await limits(), [both(read(25))]);
  assert.deepEqual(world.asks, [{ method: "POST", path: "/requests/api-call", target: "google-quota",
    authIndex: "made-up-index-a", project: "made-up-project-a", startedAt: world.startedAt }]);
  world.wall += 30 * 60_000 - 1;
  assert.deepEqual(await limits(), [both(read(25))]);
  assert.equal(world.asks.length, 1);
  world.wall += 1;
  await limits();
  assert.equal(world.asks.length, 2);
  assert.deepEqual(await limits(false), [both(read(25, null, "2026-12-28T12:30:00.000Z"))], "stored windows come with every answer");
});

void test("two reads that overlap ask an account once", async (context) => {
  const { world, limits } = await limitsRig(context, [askable("a"), askable("b")]);
  let answer: (reply: ReturnType<typeof quota>) => void = () => undefined;
  const held = new Promise<ReturnType<typeof quota>>((settle) => { answer = settle; });
  const sent = new Promise<void>((resolve) => { world.google = () => { resolve(); return world.asks.length > 1 ? quota() : held; }; });
  const first = limits();
  await sent;
  assert.deepEqual(await limits(), [both(none("failed")), undefined]);
  assert.equal(world.asks.length, 1, "the overlapping read asks neither account");
  answer(quota());
  assert.deepEqual(await first, [both(read(25)), both(read(25))]);
  assert.equal(world.asks.length, 2);
});

void test("a window Google's answer does not say clearly is not understood, on its own", async (context) => {
  const full = { status: "read", percentUsed: 0, resetAt: null, measuredAt: ASKED, after: null };
  const cases: [string, Entry[], unknown][] = [
    ["nothing left", [bucket("fiveHour", { remainingFraction: 0 })], read(100)],
    ["rounded", [bucket("fiveHour", { remainingFraction: 0.995 })], read(1)],
    ["full without a reset", [bucket("fiveHour", { remainingFraction: 1, resetTime: undefined })], full],
    ["used without a reset", [bucket("fiveHour", { resetTime: undefined })], none("not-understood")],
    ["no share", [bucket("fiveHour", { remainingFraction: undefined })], none("not-understood")],
    ["a share over one", [bucket("fiveHour", { remainingFraction: 1.5 })], none("not-understood")],
    ["a broken time", [bucket("fiveHour", { resetTime: "tomorrow" })], none("not-understood")],
    ["no bucket", [], none("not-understood")],
    ["two buckets", [bucket("fiveHour"), bucket("fiveHour")], none("not-understood")],
    ["another window name", [bucket("fiveHour", { window: WINDOWS.weekly.window })], none("not-understood")],
  ];
  for (const [name, buckets, expected] of cases) {
    const { world, limits } = await limitsRig(context, [askable("a")]);
    world.google = () => quota([...buckets, bucket("weekly")]);
    assert.deepEqual(await limits(), [{ fiveHour: expected, weekly: read(25) }], name);
  }
});

void test("buckets that match no expected Gemini window log one fixed line, unlike an unclear or empty answer", async (context) => {
  const unmatched = await limitsRig(context, [askable(FILE)]);
  unmatched.world.google = () => quota([{ bucketId: "made-up-other", window: "made-up-window", remainingFraction: 0.5, resetTime: RESET }]);
  assert.deepEqual(await unmatched.limits(), [both(none("not-understood"))]);
  assert.deepEqual(unmatched.world.logged, ["provider accounts: Google quota answer had buckets but none matched"]);

  for (const [label, buckets] of [
    ["unclear matching bucket", [bucket("fiveHour", { remainingFraction: undefined })]],
    ["empty buckets", []],
  ] as const) {
    const rig = await limitsRig(context, [askable("a")]);
    rig.world.google = () => quota([...buckets]);
    assert.deepEqual(await rig.limits(), [both(none("not-understood"))], label);
    assert.deepEqual(rig.world.logged, [], label);
  }
});

void test("a window with no name yet is never understood, whatever Google answers", () => {
  const answer = quota([{ bucketId: "", window: "", remainingFraction: 0.5, resetTime: RESET }]).body;
  const empty = { bucketId: "", window: "" };
  assert.deepEqual(parseGoogleQuota(answer, { fiveHour: empty, weekly: empty }), { kind: "read", fiveHour: null, weekly: null });
});

void test("Google quota selects the Gemini buckets from both model groups", () => {
  const body = JSON.stringify({ groups: [
    { buckets: [
      { bucketId: "gemini-5h", window: "5h", description: "Gemini short window", displayName: "Gemini five-hour", remainingFraction: 0.75, resetTime: RESET },
      { bucketId: "gemini-weekly", window: "weekly", description: "Gemini long window", displayName: "Gemini weekly", remainingFraction: 0.5, resetTime: "2026-12-29T12:00:00Z" },
    ] },
    { buckets: [
      { bucketId: "3p-5h", window: "5h", description: "Other models short window", displayName: "Other models five-hour", remainingFraction: 1 },
      { bucketId: "3p-weekly", window: "weekly", description: "Other models long window", displayName: "Other models weekly", remainingFraction: 1 },
    ] },
  ] });
  assert.deepEqual(parseGoogleQuota(JSON.stringify({ status_code: 200, body })), {
    kind: "read",
    fiveHour: { percentUsed: 25, resetAt: "2026-12-28T17:00:00.000Z" },
    weekly: { percentUsed: 50, resetAt: "2026-12-29T12:00:00.000Z" },
  });
});

void test("Google's refusal stops every account until the container is another run or the file is gone", async (context) => {
  for (const status of [401, 403, 429]) {
    const { world, limits, path } = await limitsRig(context);
    assert.deepEqual(await limits(), [both(read(25)), both(read(25))]);
    world.wall += 30 * 60_000;
    world.google = () => quota([], status);
    assert.deepEqual(await limits(), [both(none("refused")), both(read(25, "refused"))], String(status));
    world.wall += 30 * 60_000;
    await limits();
    assert.equal(world.asks.length, 3, "nothing more is asked");
    world.google = () => quota();
    if (status === 429) await rm(path);
    else world.startedAt = "2026-12-28T13:00:00Z";
    assert.deepEqual((await limits()).map((row) => row!.fiveHour.status), ["read", "read"], String(status));
  }
});

void test("any other failure keeps the last reading and waits its 30 minutes", async (context) => {
  const failures: ReturnType<typeof balancer>["world"]["google"][] = [
    () => quota([], 500), () => quota([], 400), () => ({ status: 401, body: "" }), () => ({ status: 200, body: "not an answer" }),
    () => Promise.reject(new Error("made-up timeout")),
  ];
  for (const failure of failures) {
    const { world, limits } = await limitsRig(context, [askable("a")]);
    world.google = failure;
    assert.deepEqual(await limits(), [both(none("failed"))]);
    world.google = () => quota();
    assert.deepEqual(await limits(), [both(none("failed"))]);
    assert.equal(world.asks.length, 1);
    world.wall += 30 * 60_000;
    await limits();
    world.wall += 30 * 60_000;
    world.google = failure;
    assert.deepEqual(await limits(), [both(read(25, null, "2026-12-28T12:30:00.000Z"))]);
  }
});

void test("a limits file that cannot be read or written means Google is not asked", async (context) => {
  for (const spoil of [(path: string) => writeFile(path, "{"), (path: string) => writeFile(path, '{"version":2}'), (path: string) => mkdir(path)]) {
    const { world, limits, path } = await limitsRig(context, [askable("a")]);
    await spoil(path);
    assert.deepEqual(await limits(), [both(none("failed"))]);
    assert.equal(world.asks.length, 0);
    assert.ok(world.logged.some((line) => line.startsWith("provider accounts: gemini limits file")));
  }
  const unwritable = await limitsRig(context, [askable("a")]);
  unwritable.world.failWrite = true;
  assert.deepEqual(await unwritable.limits(), [both(none("failed"))]);
  assert.equal(unwritable.world.asks.length, 0);
  assert.ok(unwritable.world.logged.includes("provider accounts: gemini limits file not written"));
});

void test("a left-over pending mark shows stopped on every askable account and logs once per read, but not while under way", async (context) => {
  const { world, limits, reopen } = await limitsRig(context, [askable("a"), askable("b"), askable("c")]);
  world.google = () => {
    if (world.asks.length === 1) return quota();
    world.failWrite = true;
    return quota([], 500);
  };
  await limits();
  assert.equal(world.asks.length, 2);
  world.failWrite = false;
  world.logged.length = 0;

  const restarted = reopen();
  world.wall += 40_000 - 1;
  assert.deepEqual(await limits(true, restarted), [both(read(25)), both(none("failed")), undefined]);
  assert.deepEqual(world.logged, [], "a mark under way logs nothing");

  world.wall += 1;
  const expected = [both(read(25, "stopped")), both(none("stopped")), both(none("stopped"))];
  const stoppedLine = "provider accounts: gemini limits stopped by an unfinished question; restart the balancer's container or delete google-limits.json";
  assert.deepEqual(await limits(true, restarted), expected);
  assert.deepEqual(world.logged, [stoppedLine]);
  assert.deepEqual(await limits(false, restarted), expected);
  assert.deepEqual(world.logged, [stoppedLine, stoppedLine]);
  assert.equal(world.asks.length, 2);
});

void test("a container start time change between opening and the question sends nothing, clears its mark and ends the step", async (context) => {
  const { world, limits, path } = await limitsRig(context, [askable("a"), askable("b")]);
  world.liveStartedAt = world.startedAt;
  world.onCredentials = () => { world.liveStartedAt = "2026-12-28T13:00:00Z"; };
  await limits();
  assert.equal(world.asks.length, 0);
  assert.equal(world.calls.filter((call) => call === "POST /requests/api-call").length, 1, "loop ends on mismatch");
  assert.equal((JSON.parse(await readFile(path, "utf8")) as { pending: unknown }).pending, null);
  world.onCredentials = undefined;
  world.startedAt = world.liveStartedAt;
  assert.deepEqual(await limits(), [both(none("failed")), both(read(25))]);
  assert.equal(world.asks.length, 1);
});

void test("an older read overlapping a newer container run's saved refusal leaves the refusal intact and asks nothing", async (context) => {
  const { world, limits, path } = await limitsRig(context, [askable("a"), askable("b")]);
  const paused = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  world.onCredentials = () => {
    world.onCredentials = undefined;
    reached.resolve();
    return paused.promise;
  };
  const older = limits();
  await reached.promise;

  world.startedAt = "2026-12-28T13:00:00Z";
  world.google = () => quota([], 403);
  assert.deepEqual(await limits(), [both(none("refused")), both(none("refused"))]);
  assert.equal(world.asks.length, 1);

  world.google = () => quota();
  paused.resolve();
  assert.deepEqual(await older, [both(none("refused")), both(none("refused"))]);
  assert.equal(world.asks.length, 1, "older read asks nothing");
  const saved = JSON.parse(await readFile(path, "utf8")) as { refusal: unknown };
  assert.deepEqual(saved.refusal, { containerId: world.containerId, startedAt: "2026-12-28T13:00:00Z", account: machineSecretHash("a") });
});

void test("a thrown question clears its mark and stops this step, and the next read asks the next account", async (context) => {
  const { world, limits, path } = await limitsRig(context, [askable("a"), askable("b")]);
  world.google = () => Promise.reject(new Error("made-up timeout"));
  await limits();
  assert.equal(world.asks.length, 1);
  assert.equal((JSON.parse(await readFile(path, "utf8")) as { pending: unknown }).pending, null);

  world.google = () => quota();
  assert.deepEqual(await limits(), [both(none("failed")), both(read(25))]);
  assert.equal(world.asks.length, 2);

  const nonOk = await limitsRig(context, [askable("a"), askable("b")]);
  nonOk.world.google = () => nonOk.world.asks.length === 1 ? { status: 500, body: "" } : quota();
  assert.deepEqual(await nonOk.limits(), [both(none("failed")), both(read(25))]);
  assert.equal(nonOk.world.asks.length, 2, "a non-200 balancer reply still asks the next account in the same step");
});

void test("a refusal or pending mark lifts when only the container ID changes", async (context) => {
  const { world, limits } = await limitsRig(context, [askable("a"), askable("b")]);
  world.google = () => quota([], 403);
  assert.deepEqual(await limits(), [both(none("refused")), both(none("refused"))]);
  assert.equal(world.asks.length, 1);

  world.containerId = "d".repeat(64);
  world.wall += 30 * 60_000;
  world.google = () => { world.failWrite = true; return quota([], 500); };
  await limits();
  world.failWrite = false;
  assert.equal(world.asks.length, 2, "a new container ID lifts the saved refusal");

  world.containerId = "e".repeat(64);
  world.wall += 30 * 60_000;
  world.google = () => quota();
  assert.deepEqual((await limits()).map((row) => row!.fiveHour.status), ["read", "read"]);
  assert.equal(world.asks.length, 4, "a new container ID lifts the pending mark too");
});

void test("an unsaved refusal holds for its container run until the file is deleted, and a later container's saved refusal stops the rest", async (context) => {
  const { world, limits, reopen, path } = await limitsRig(context);
  world.google = () => { world.failWrite = true; return quota([], 403); };
  assert.deepEqual(await limits(), [both(none("refused")), both(none("refused"))]);
  world.failWrite = false;
  await limits();
  assert.equal(world.asks.length, 1);

  world.startedAt = "2026-12-28T13:00:00Z";
  world.wall += 30 * 60_000;
  world.google = () => quota([], 403);
  const afterRestart = await limits();
  assert.equal(world.asks.length, 2, "two accounts are asked twice in total, not three times");
  assert.deepEqual(afterRestart, [both(none("refused")), both(none("refused"))]);

  await rm(path);
  world.google = () => quota();
  assert.deepEqual((await limits()).map((row) => row!.fiveHour.status), ["read", "read"]);
  assert.equal(world.asks.length, 4, "deleting the file lifts a saved refusal");

  world.wall += 30 * 60_000;
  world.google = () => { world.failWrite = true; return quota([], 403); };
  await limits();
  world.failWrite = false;
  await limits(true, reopen());
  assert.equal(world.asks.length, 5, "the pre-written pending mark keeps the stop across a connector restart");
  await rm(path);
  world.google = () => quota();
  assert.deepEqual((await limits()).map((row) => row!.fiveHour.status), ["read", "read"]);
  assert.equal(world.asks.length, 7, "deleting the file lifts an unsaved refusal too");
});

void test("only an account that shares and has its own name, index and project is asked, while there is time", async (context) => {
  const paused = askable("c", { quota_blocked: true });
  const files = [askable("a", { disabled: true }), askable("b", { requires_sign_in: true }), paused,
    askable("d", { auth_index: undefined }), askable("e", { project_id: "made-up$TOKEN$" }), askable("f"), askable("f")];
  const { world, limits } = await limitsRig(context, files);
  const rows = await limits();
  assert.deepEqual(rows, [both(none("not-asked")), both(none("not-asked")), both(read(25)),
    both(none("failed")), both(none("failed")), both(none("failed")), both(none("failed"))]);
  assert.equal(world.asks.length, 1);

  const slow = await limitsRig(context);
  slow.world.google = () => { slow.world.now += 25_001; return quota(); };
  assert.deepEqual(await slow.limits(), [both(read(25)), undefined]);
  assert.equal(slow.world.asks.length, 1);
});

void test("Gemini reset identity survives removal and a changed auth index", async context => {
  const { world, port, path } = await limitsRig(context, [askable(FILE), askable("second")]);
  const ids = async (negotiated: boolean, reader = port) => {
    const result = await reader.usage(signal(), false, negotiated);
    assert.ok(result.status === "usage" && result.accounts.status === "read");
    return result.accounts.rows.map(row => row.resetAccountId);
  };
  const before = await ids(true);
  assert.equal(new Set(before).size, 2);
  assert.notEqual(before[0], machineSecretHash(FILE));
  assert.deepEqual(await ids(true, balancer(world.files, path).port), before);
  world.files = [askable("second", { auth_index: "moved-index" })];
  assert.deepEqual(await ids(true), [before[1]]);
  assert.deepEqual(await ids(false), [undefined]);
});

void test("neither the answer, the file nor the log holds what names an account", async (context) => {
  const index = "secret-marker-index";
  const project = "secret-marker-project";
  const header = "secret-marker-header";
  const rawReply = "secret-marker-raw-reply";
  const markers = /secret-marker|antigravity|example\.invalid/u;
  const entry = askable(FILE, { auth_index: index, project_id: project });
  const cases: readonly (readonly [string, ReturnType<typeof balancer>["world"]["google"]])[] = [
    ["ok reply", () => ({ status: 200, body: JSON.stringify({ status_code: 200, header: { [header]: [rawReply] },
      body: JSON.stringify({ raw: rawReply, groups: [{ displayName: rawReply, buckets: [bucket("fiveHour"), bucket("weekly")] }] }) }) })],
    ["refused reply", () => ({ status: 200, body: JSON.stringify({ status_code: 403, header: { [header]: [rawReply] }, body: rawReply }) })],
    ["unparseable reply", () => ({ status: 200, body: `{not-json:${rawReply}:${header}:${index}:${project}:${FILE}` })],
    ["thrown error", () => Promise.reject(new Error(`${rawReply} ${header} ${index} ${project} ${FILE}`))],
  ];
  for (const [label, reply] of cases) {
    const { world, port, path } = await limitsRig(context, [entry]);
    world.google = reply;
    const result = await port.usage(signal(), true, true);
    const cached = await port.usage(signal(), false, true);
    assert.ok(result.status === "usage" && result.accounts.status === "read");
    assert.ok(cached.status === "usage" && cached.accounts.status === "read");
    const id = result.accounts.rows[0]?.resetAccountId;
    assert.match(id ?? "", /^[a-f0-9]{64}$/u);
    assert.equal(cached.accounts.rows[0]?.resetAccountId, id);
    const saved = await readFile(path, "utf8").catch(() => "");
    assert.doesNotMatch(JSON.stringify([result, world.logged, saved]), markers, label);
  }
});

void test("quota cooldowns clear once after a newer Google reading shows room in both windows, never affecting other locks or accounts", async (context) => {
  const later = "2026-12-30T12:00:00.000Z";
  const quotaLock = (model = "secret-model-neon") => ({ scope: "model", model_key: model, reason: "quota", retry_at: later });
  const otherLock = { scope: "model", model_key: "gemini-4-neon-high", reason: "transient_error", retry_at: later };
  const rig = await limitsRig(context, [
    askable(FILE, { quota_blocked: true, next_retry_after: later, cooldowns: [quotaLock("secret-model-a"), quotaLock("secret-model-b")] }),
    askable("other-account", { quota_blocked: true, next_retry_after: later, cooldowns: [quotaLock(), otherLock] }),
    askable("full-account", { quota_blocked: true, next_retry_after: later, cooldowns: [quotaLock()] }),
  ]);
  rig.world.models = { [FILE]: ["secret-model-a", "secret-model-b"], "other-account": ["gemini-4-neon-high"], "full-account": ["secret-model-neon"] };
  rig.world.google = () => {
    const last = rig.world.asks.at(-1);
    return last !== undefined && "authIndex" in last && last.authIndex === "made-up-index-full-account"
      ? quota([bucket("fiveHour", { remainingFraction: 0 }), bucket("weekly")]) : quota();
  };
  const readUsage = async (ask = true, port = rig.port) => {
    const result = await port.usage(signal(), ask);
    assert.ok(result.status === "usage" && result.accounts.status === "read", JSON.stringify(result));
    return result.accounts.rows;
  };
  await readUsage(true);
  assert.deepEqual(rig.world.resets, [], "reading at the same instant as first seen does not clear yet");
  rig.world.wall += 30 * 60_000;
  const clearedAt = new Date(rig.world.wall).toISOString();
  const cleared = await readUsage(true);
  assert.deepEqual(rig.world.resets, [{ method: "POST", path: "/routing/cooldown/reset", body: { auth_index: `made-up-index-${FILE}` } }]);
  assert.deepEqual(cleared[0]?.state, "active");
  assert.deepEqual(cleared[0]?.clearedLocks, { count: 2, at: clearedAt });
  assert.equal(cleared[1]?.clearedLocks, undefined);
  assert.equal(cleared[2]?.clearedLocks, undefined);
  const stored = await readFile(join(rig.folder, "google-cooldowns.json"), "utf8");
  assert.doesNotMatch(JSON.stringify([cleared, rig.world.logged, stored]), /antigravity|example\.invalid|made-up-index|secret-model/u);
  const again = await readUsage(false, rig.reopen());
  assert.equal(rig.world.resets.length, 1);
  assert.deepEqual(again[0]?.clearedLocks, { count: 2, at: clearedAt });
  // A returning 429 carries a later retry_at and must still stay blocked until the cleared lock ends.
  const laterAgain = "2026-12-31T12:00:00.000Z";
  rig.world.files[0] = { ...rig.world.files[0]!, quota_blocked: true,
    cooldowns: [{ ...quotaLock("secret-model-a"), retry_at: laterAgain }, quotaLock("secret-model-b")] };
  rig.world.wall += 30 * 60_000;
  const returned = await readUsage(true, rig.reopen());
  assert.equal(rig.world.resets.length, 1, "a returning lock with a later retry_at stays after restart");
  assert.equal(returned[0]?.clearedLocks, undefined);
  rig.world.wall = Date.parse(later);
  assert.equal((await readUsage(false))[0]?.clearedLocks, undefined);

  const notRoomCases: readonly (readonly [string, () => ReturnType<typeof quota>, boolean])[] = [
    ["missing window", () => quota([bucket("fiveHour")]), false],
    ["unread account", () => quota([], 500), false],
    ["stale reading", () => quota(), true],
    ["passed reset", () => quota([bucket("fiveHour", { resetTime: new Date(Date.parse(ASKED) + 10 * 60_000).toISOString() }), bucket("weekly")]), false],
    ["full five-hour", () => quota([bucket("fiveHour", { remainingFraction: 0 }), bucket("weekly")]), false],
    ["full weekly", () => quota([bucket("fiveHour"), bucket("weekly", { remainingFraction: 0 })]), false],
  ];
  for (const [label, reply, stale] of notRoomCases) {
    const check = await limitsRig(context, [askable("a", { cooldowns: [quotaLock()] })]);
    await check.limits(false);
    if (stale) {
      const measuredAt = new Date(Date.parse(ASKED) + 1_000).toISOString();
      const share = { percentUsed: 25, resetAt: "2026-12-28T17:00:00.000Z" };
      await writeFile(check.path, JSON.stringify({ version: 1, pending: null, refusal: null,
        accounts: { [machineSecretHash("a")]: { askedAt: measuredAt, reading: { measuredAt, fiveHour: share, weekly: share } } } }));
      check.world.wall += 45 * 60_000 + 1_000;
      await check.limits(false);
    } else {
      check.world.wall += 30 * 60_000;
      check.world.google = reply;
      await check.limits(true);
    }
    assert.deepEqual(check.world.resets, [], label);
  }

  const corrupt = await limitsRig(context, [askable("a", { cooldowns: [quotaLock()] })]);
  await writeFile(join(corrupt.folder, "google-cooldowns.json"), '{"version":2}');
  await corrupt.limits(true);
  corrupt.world.wall += 30 * 60_000;
  assert.equal((await corrupt.limits(true))[0]?.fiveHour.status, "read", "usage limits still read");
  assert.deepEqual(corrupt.world.resets, []);
  assert.ok(corrupt.world.logged.some(line => line.startsWith("provider accounts: gemini cooldowns file not read")));

  const guards = await limitsRig(context, [
    askable("dup-a", { auth_index: "shared-idx", cooldowns: [quotaLock()] }),
    askable("dup-b", { auth_index: "shared-idx", cooldowns: [quotaLock()] }),
    askable("bad-scope", { cooldowns: [quotaLock(), { scope: "unknown", retry_at: later }] }),
    askable("reset-fail", { cooldowns: [quotaLock()] }),
  ]);
  guards.world.resetStatus = 500;
  await guards.limits(true);
  guards.world.wall += 30 * 60_000;
  const afterFail = await guards.port.usage(signal(), true);
  assert.ok(afterFail.status === "usage" && afterFail.accounts.status === "read");
  assert.deepEqual(guards.world.resets.map(entry => "body" in entry ? entry.body : undefined), [{ auth_index: "made-up-index-reset-fail" }]);
  assert.equal(afterFail.accounts.rows[3]?.clearedLocks, undefined);
  guards.world.resetStatus = 200;
  guards.world.wall += 30 * 60_000;
  await guards.limits(true);
  assert.equal(guards.world.resets.length, 1, "a failed reset is not retried");
});
