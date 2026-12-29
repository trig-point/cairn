import assert from "node:assert/strict";
import test from "node:test";
import type { ProviderAccountsResult } from "@cairn/contract";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { CliproxyReadError, type CliproxyManagement } from "@cairn/host-service/cliproxy-management";
import { createGoogleAccounts, refusingSignIn } from "../src/uplink/google-accounts.ts";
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

/** A balancer in memory: what it lists, how it answers a paste and what each status read says. */
function balancer(held: Entry[] = [geminiKey]) {
  const world = {
    files: held, keys: [] as string[], callback: 200 as number | "lost", statuses: [{ status: "ok" }] as Entry[], saves: google(),
    cancel: 200, stopped: false, openError: undefined as Error | undefined, keyUsage: 200, now: 0, asked: null as string | null, sent: [] as unknown[], calls: [] as string[], logged: [] as string[], state: "made-up-state-1",
  };
  let links = 0;
  const answer = (request: Parameters<CliproxyManagement>[0]) => {
    const path = request.path.split("?")[0]!;
    world.calls.push(`${request.method} ${path}`);
    const ok = (body: unknown, status = 200) => ({ status, body: JSON.stringify(body) });
    if (path === "/credentials" && request.method === "GET") return ok({ files: world.files });
    if (path === "/observability/usage/api-keys") return ok({}, world.keyUsage);
    if (path === "/config/api-keys/gemini") {
      const entries = world.keys.map((key) => ({ name: `cairn-${machineSecretHash(key)}`, priority: 0, "proxy-url": "direct", "request-retry": 0, models: [{ name: "gemini-helium" }], keys: [{ "api-key": key }] }));
      return { status: 200, etag: `"${"a".repeat(64)}"`, body: JSON.stringify(entries) };
    }
    if (path === "/credentials") { world.files = world.files.filter((file) => file.name !== new URLSearchParams(request.path.split("?")[1]).get("name")); return ok({ status: "ok" }); }
    if (path === "/oauth/auth-url") {
      links += 1;
      world.asked = new URLSearchParams(request.path.split("?")[1]).get("name");
      world.state = `made-up-state-${links}`;
      const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      url.search = new URLSearchParams({ redirect_uri: "http://localhost:51121/oauth-callback", scope: "https://www.googleapis.com/auth/cloud-platform", state: world.state }).toString();
      return ok({ status: "ok", url: url.href, state: world.state });
    }
    if (path === "/oauth/session") return ok({}, world.cancel);
    if (path === "/oauth/status") return ok(world.statuses.length > 1 ? world.statuses.shift() : world.statuses[0]);
    assert.ok(request.method === "POST");
    world.sent.push(request.body);
    if (world.callback === "lost") throw new Error("lost");
    if (world.callback === 200 && world.statuses[0]!.status !== "error") world.files = [...world.files.filter((file) => file.name !== world.saves.name), world.saves];
    return ok({}, world.callback);
  };
  const manage: CliproxyManagement = (request) => new Promise((resolve) => { resolve(answer(request)); });
  const port = createGoogleAccounts({ open: () => world.openError !== undefined ? Promise.reject(world.openError) : world.stopped ? Promise.reject(new Error("stopped")) : Promise.resolve(manage), onDiagnostic: (message) => world.logged.push(message),
    clock: () => world.now, pause: () => { world.now += 5_000; return Promise.resolve(); } });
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
  return { world, port, rows, start, pasted, paste };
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

void test("the usage read sends counts and states and none of the balancer's eight identifying fields", async () => {
  const hidden = ["name", "id", "label", "email", "account", "project_id", "path", "status_message"];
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
