import { PROVIDER_KEYS_PATH } from "@cairn/contract";
import { createProviderKeysDispatch, createProviderKeysHandler } from "../src/provider-keys.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request as send } from "node:http";
import { test, type TestContext } from "node:test";
import { PROVIDER_ACCOUNTS_PATH, PROVIDER_ENDPOINTS_PATH } from "@cairn/contract";
import { createProviderAccountsDispatch, createProviderAccountsHandler } from "../src/provider-accounts.ts";
import { createGrokModelsDispatch, createGrokModelsHandler, GROK_MODELS_PATH } from "../src/paid-codex-model.ts";
import { createProviderEndpointsDispatch, createProviderEndpointsHandler } from "../src/provider-endpoints.ts";

import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readGatewayWritesPaused, recordMoveOutcome, recordOpenMove, resolveHostRecordPaths } from "@cairn/contract/host-record";
import { GatewayPause } from "../src/gateway-pause.ts";
import { gatewayPauseDisposition } from "../src/gateway-pause-request.ts";

const origin = "https://localhost:8443";
const available = { status: "available", observedAt: "2026-12-24T06:00:00.000Z", accounts: [] } as const;
const body = JSON.stringify({ balancer: "codex", op: "list" });
type Verifier = NonNullable<Parameters<typeof createProviderAccountsHandler>[2]>;
type Config = Parameters<typeof createProviderAccountsHandler>[0];

const config = { allowedOrigins: [origin], authToken: { reveal: () => "host-token" } } as unknown as Config;
const operator = (expiresAt = Date.now() + 60_000) => ({ verify: () => Promise.resolve({
  kind: "identity", email: "operator@localhost",
  operatorAccess: { email: "operator@localhost", assertion: "verified", expiresAt },
}) }) as unknown as Verifier;

async function route(context: TestContext, verifier: Verifier | undefined,
  answer: () => unknown = () => available, logged: string[] = [],
  create: typeof createProviderAccountsHandler = createProviderAccountsHandler, path: string = PROVIDER_ACCOUNTS_PATH) {
  const reached: unknown[] = [];
  const replies: string[] = [];
  const handle = create(config, (request) => { reached.push(request); return Promise.resolve(answer() as never); }, verifier, (message) => logged.push(message));
  const server = createServer((request, response) => { handle(request, response); });
  context.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const call = (headers: Record<string, string>, method = "POST", text = body) => new Promise<number>((resolve, reject) => {
    const outgoing = send({ host: "127.0.0.1", port: address.port, path, method, agent: false,
      headers: { "content-type": "application/json", ...headers } }, (response) => {
        let text = "";
        response.on("data", (chunk: Buffer) => { text += chunk.toString("utf8"); });
        response.on("end", () => { replies.push(text); resolve(response.statusCode ?? 0); });
      });
    outgoing.on("error", reject);
    outgoing.end(method === "GET" ? undefined : text);
  });
  return { reached, replies, call };
}

void test("only an Access operator on the exact origin reaches the accounts action", async (context) => {
  const logged: string[] = [];
  const { reached, replies, call } = await route(context, operator(), undefined, logged);
  assert.equal(await call({ origin }, "GET"), 403);
  assert.equal(await call({}), 403);
  assert.equal(await call({ origin: "https://localhost:9443" }), 403);
  assert.equal(await call({ origin, authorization: "Bearer host-token" }), 403);
  assert.equal(await call({ origin }, "POST", JSON.stringify({ balancer: "codex", op: "remove" })), 400);
  const write = JSON.stringify({ balancer: "codex", op: "remove", handle: "a".repeat(43) });
  assert.equal(await call({}, "POST", write), 403);
  assert.equal(await call({ origin, authorization: "Bearer host-token" }, "POST", write), 403);
  assert.equal(await call({ origin, authorization: "Bearer host-token" }, "POST", JSON.stringify({ balancer: "claude", op: "list" })), 403);
  const paste = (code: string) => JSON.stringify({ balancer: "claude", op: "sign-in-code", attemptId: "a".repeat(22), code });
  assert.equal(await call({ origin, authorization: "Bearer host-token" }, "POST", paste("made-up")), 403);
  assert.equal(await call({}, "POST", paste("made-up")), 403);
  assert.equal(await call({ origin }, "POST", paste("Zq9 vKx")), 400);
  assert.doesNotMatch(JSON.stringify([replies, logged]), /Zq9|vKx/u);
  for (const op of ["remove", "rename"] as const) {
    const change = JSON.stringify({ balancer: "claude", op, handle: "a".repeat(43), ...(op === "rename" ? { label: "Spare" } : {}) });
    assert.equal(await call({ origin, authorization: "Bearer host-token" }, "POST", change), 403, op);
  }
  assert.deepEqual(reached, []);
  assert.equal(await call({ origin }), 200);
  assert.deepEqual(reached, [JSON.parse(body)]);
});

void test("the browser route refuses the host's own usage read", async (context) => {
  const { reached, call } = await route(context, operator());
  assert.equal(await call({ origin }, "POST", JSON.stringify({ balancer: "gemini", op: "usage" })), 400);
  assert.equal(await call({ origin }, "POST", JSON.stringify({ balancer: "gemini", op: "muse-usage", limits: true })), 400);
  assert.deepEqual(reached, []);
});

void test("a Grok claim without person verification never reaches the gateway", async (context) => {
  const claim = JSON.stringify({ balancer: "gemini", op: "claim-grok" });
  for (const verifier of [operator(), { ...operator(), personWebOrigin: origin }]) {
    const { reached, replies, call } = await route(context, verifier);
    assert.equal(await call({ origin }, "POST", claim), 403);
    assert.match(replies[0] ?? "", /person-check-refused/u);
    assert.deepEqual(reached, []);
  }
});

void test("a bearer token is refused on a host without an Access verifier", async (context) => {
  const { reached, call } = await route(context, undefined);
  assert.equal(await call({ origin, authorization: "Bearer host-token" }), 403);
  assert.deepEqual(reached, []);
});

void test("a host whose fleet has no gateway answers not-configured for Claude's and Codex's lists", async () => {
  const dispatch = createProviderAccountsDispatch({
    relay: undefined, usage: undefined, onAccountsAdded: () => undefined,
    authority: () => ({ dispatch: () => assert.fail("sent") }) as never,
    uplink: () => ({ actionCapabilitiesFor: () => ["balancer.accounts"] as never }),
  });
  for (const balancer of ["claude", "codex"] as const) {
    assert.deepEqual(await dispatch({ balancer, op: "list" }, () => true), { status: "unavailable", reason: "not-configured" }, balancer);
  }
});

void test("nothing is sent without codex-lb, to another machine, to an older connector or after sign-out", async () => {
  const sent: string[] = [];
  const dispatch = (usageNodeId: string | undefined, capabilities: readonly string[], balancers = ["codex"]) => createProviderAccountsDispatch({
    relay: { gatewayNodeId: "gateway-node", balancers } as never, usage: usageNodeId === undefined ? undefined : { mode: "explicit", nodeId: usageNodeId },
    onAccountsAdded: () => undefined,
    authority: () => ({ dispatch: (nodeId: string) => { sent.push(nodeId); throw new Error("unexpected send"); } }) as never,
    uplink: () => ({ actionCapabilitiesFor: () => capabilities as never }),
  });
  const request = { balancer: "codex", op: "list" } as const;
  assert.deepEqual(await dispatch(undefined, ["pane.read"], ["claude"])(request, () => true), { status: "unavailable", reason: "not-in-gateway" });
  assert.deepEqual(await dispatch("other-node", ["balancer.accounts"])(request, () => true), { status: "unavailable", reason: "wrong-machine" });
  assert.deepEqual(await dispatch(undefined, ["pane.read"])(request, () => true), { status: "unavailable", reason: "unsupported" });
  assert.deepEqual(await dispatch(undefined, [])(request, () => true), { status: "unavailable", reason: "unreachable" });
  assert.equal(await dispatch(undefined, ["balancer.accounts"])(request, () => false), undefined);
  const claude = { balancer: "claude", op: "list" } as const;
  assert.deepEqual(await dispatch(undefined, ["balancer.accounts"], ["codex"])(claude, () => true), { status: "unavailable", reason: "not-in-gateway" });
  assert.deepEqual(sent, []);
  // codex-lb's usage machine does not hold back TeamClaude's list.
  await assert.rejects(dispatch("other-node", ["balancer.accounts"], ["claude"])(claude, () => true), /unexpected send/u);
  assert.deepEqual(sent, ["gateway-node"]);
});

void test("a change whose reply never settles is unconfirmed, and a list is read as failed", async () => {
  const dispatch = createProviderAccountsDispatch({
    relay: { gatewayNodeId: "gateway-node", balancers: ["codex", "claude"] } as never, usage: undefined, onAccountsAdded: () => undefined,
    authority: () => ({ dispatch: () => ({ kind: "sent", settled: Promise.resolve({ settlement: { outcome: "unknown" } }) }) }) as never,
    uplink: () => ({ actionCapabilitiesFor: () => ["balancer.accounts"] as never }),
  });
  assert.deepEqual(await dispatch({ balancer: "codex", op: "remove", handle: "a".repeat(43) }, () => true), { status: "unconfirmed" });
  assert.deepEqual(await dispatch({ balancer: "codex", op: "add" }, () => true), { status: "unconfirmed" });
  assert.deepEqual(await dispatch({ balancer: "claude", op: "sign-in-code", attemptId: "a".repeat(22), code: "made-up" } as never, () => true), { status: "unconfirmed" });
  // A lost poll changed nothing, so the page may ask again.
  assert.deepEqual(await dispatch({ balancer: "codex", op: "sign-in-status", attemptId: "a".repeat(22) }, () => true),
    { status: "unavailable", reason: "read-failed" });
  assert.deepEqual(await dispatch({ balancer: "codex", op: "list" }, () => true), { status: "unavailable", reason: "read-failed" });
});

void test("of a sign-in's polls only its end is logged", async (context) => {
  const logged: string[] = [];
  let answer: object = { status: "pending" };
  const { call } = await route(context, operator(), () => answer, logged);
  const ask = () => call({ origin }, "POST", JSON.stringify({ balancer: "codex", op: "sign-in-status", attemptId: "a".repeat(22) }));
  for (const next of [{ status: "pending" }, { status: "unavailable", reason: "unreachable" }, { status: "unavailable", reason: "read-failed" }, { status: "unavailable", reason: "authentication-failed" }, { status: "done" }]) {
    answer = next;
    assert.equal(await ask(), 200);
  }
  assert.deepEqual(logged, ["provider accounts: codex sign-in-status answered: done"]);
});

void test("only an Access operator on the exact origin reaches the endpoints action", async (context) => {
  const list = JSON.stringify({ balancer: "endpoints", op: "list" });
  const { reached, call } = await route(context, operator(), undefined, undefined, createProviderEndpointsHandler as never, PROVIDER_ENDPOINTS_PATH);
  assert.equal(await call({}, "POST", list), 403);
  assert.equal(await call({ origin, authorization: "Bearer host-token" }, "POST", list), 403);
  assert.equal(await call({ origin }, "POST", body), 400);
  assert.deepEqual(reached, []);
  assert.equal(await call({ origin }, "POST", list), 200);
  assert.deepEqual(reached, [JSON.parse(list)]);
});

void test("an endpoint request needs a Gemini gateway, and a change that never settles is unconfirmed", async () => {
  const dispatch = (balancers: readonly string[], capabilities: readonly string[]) => createProviderEndpointsDispatch({
    relay: { gatewayNodeId: "gateway-node", balancers } as never,
    authority: () => ({ dispatch: () => ({ kind: "sent", settled: Promise.resolve({ settlement: { outcome: "unknown" } }) }) }) as never,
    uplink: () => ({ actionCapabilitiesFor: () => capabilities as never }),
  });
  const list = { balancer: "endpoints", op: "list" } as const;
  assert.deepEqual(await dispatch(["codex"], ["balancer.gatewayEndpoints"])(list, () => true), { status: "unavailable", reason: "not-configured" });
  assert.deepEqual(await dispatch(["gemini"], ["balancer.accounts"])(list, () => true), { status: "unavailable", reason: "unsupported" });
  const remove = { balancer: "endpoints", op: "remove", name: "local", revision: "a".repeat(43) } as const;
  assert.deepEqual(await dispatch(["gemini"], ["balancer.gatewayEndpoints"])(remove, () => true), { status: "unconfirmed" });
});

void test("only a finished add or sign-in reports an added account", async () => {
  let result: object = { status: "done" };
  const added: string[] = [];
  const dispatch = createProviderAccountsDispatch({
    relay: { gatewayNodeId: "gateway-node", balancers: ["codex", "claude"] } as never, usage: undefined,
    authority: () => ({ dispatch: () => ({ kind: "sent", settled: Promise.resolve({ settlement: { outcome: "ok", result } }) }) }) as never,
    uplink: () => ({ actionCapabilitiesFor: () => ["balancer.accounts"] as never }),
    onAccountsAdded: balancer => added.push(balancer),
  });
  await dispatch({ balancer: "codex", op: "remove", handle: "a".repeat(43) }, () => true);
  await dispatch({ balancer: "codex", op: "rename", handle: "a".repeat(43), label: "work" }, () => true);
  assert.deepEqual(added, []);
  await dispatch({ balancer: "codex", op: "add" }, () => true);
  await dispatch({ balancer: "codex", op: "sign-in-status", attemptId: "a".repeat(22) }, () => true);
  result = { status: "pending" };
  await dispatch({ balancer: "codex", op: "sign-in-status", attemptId: "a".repeat(22) }, () => true);
  assert.deepEqual(added, ["codex", "codex"]);
  // Claude's add and sign-in end on the pasted code, not on a poll.
  result = { status: "done" };
  await dispatch({ balancer: "claude", op: "sign-in-code", attemptId: "a".repeat(22), code: "made-up" } as never, () => true);
  assert.deepEqual(added, ["codex", "codex", "claude"]);
});

void test("an add or sign-in that ends unconfirmed counts as an added account, and a refusal does not", async () => {
  let settlement: object = { outcome: "ok", result: { status: "unconfirmed" } };
  const added: string[] = [];
  const dispatch = createProviderAccountsDispatch({
    relay: { gatewayNodeId: "gateway-node", balancers: ["codex", "claude"] } as never, usage: undefined,
    authority: () => ({ dispatch: () => ({ kind: "sent", settled: Promise.resolve({ settlement }) }) }) as never,
    uplink: () => ({ actionCapabilitiesFor: () => ["balancer.accounts"] as never }),
    onAccountsAdded: balancer => added.push(balancer),
  });
  const paste = { balancer: "claude", op: "sign-in-code", attemptId: "a".repeat(22), code: "made-up" } as never;
  const poll = { balancer: "codex", op: "sign-in-status", attemptId: "a".repeat(22) } as const;
  await dispatch(paste, () => true);
  await dispatch(poll, () => true);
  assert.deepEqual(added, ["claude", "codex"]);
  settlement = { outcome: "unknown" };
  await dispatch(paste, () => true);
  assert.deepEqual(added, ["claude", "codex", "claude"]);
  await dispatch(poll, () => true);
  await dispatch({ balancer: "codex", op: "remove", handle: "a".repeat(43) }, () => true);
  settlement = { outcome: "ok", result: { status: "unavailable", reason: "paste-refused" } };
  await dispatch(paste, () => true);
  assert.deepEqual(added, ["claude", "codex", "claude"]);
});

void test("only an Access operator reaches the provider keys action, and no refusal quotes the key", async (context) => {
  const canary = ["AIzaSy", "Canary-Zq9vKx", "Wm4tRcJd2wXeHs8"].join("");
  const add = JSON.stringify({ balancer: "gemini", op: "add", key: canary });
  const logged: string[] = [];
  const { reached, replies, call } = await route(context, operator(), () => ({ status: "added", fingerprint: "a".repeat(64) }), logged,
    createProviderKeysHandler as never, PROVIDER_KEYS_PATH);
  assert.equal(await call({}, "POST", add), 403);
  assert.equal(await call({ origin, authorization: "Bearer host-token" }, "POST", add), 403);
  assert.equal(await call({ origin }, "POST", JSON.stringify({ balancer: "gemini", op: "add", key: `${canary} ` })), 400);
  assert.deepEqual(reached, []);
  assert.equal(await call({ origin }, "POST", add), 200);
  assert.deepEqual(reached, [JSON.parse(add)]);
  assert.equal(`${replies.join()}${logged.join()}`.includes("Zq9vKx"), false);
});

void test("the host sends a Gemini key only to a gateway that offers it, with debug off, and no reply carries it", async () => {
  const canary = ["AIzaSy", "Canary-Zq9vKx", "Wm4tRcJd2wXeHs8"].join("");
  const sent: unknown[] = [];
  let settlement: object = { outcome: "unknown" };
  let liveAtSend = true;
  const dispatch = (capabilities: readonly string[], debug = false, balancers = ["gemini"]) => createProviderKeysDispatch({
    relay: { gatewayNodeId: "gateway-node", balancers } as never, debugEnabled: () => debug,
    authority: () => ({ dispatch: (...args: unknown[]) => {
      const options = args[4] as { restartOperatorCurrent?: () => boolean };
      if (options.restartOperatorCurrent?.() === false) {
        return { kind: "sent", settled: Promise.resolve({ settlement: { outcome: "refused", cause: "operator-session-required" } }) };
      }
      sent.push(args[3]);
      return { kind: "sent", settled: Promise.resolve({ settlement }) };
    } }) as never,
    uplink: () => ({ actionCapabilitiesFor: () => capabilities as never }),
  });
  const add = { balancer: "gemini", op: "add", key: canary } as const;
  const offers = ["balancer.providerKeys"];
  const reason = (value: string) => ({ status: "unavailable", reason: value });
  assert.deepEqual(await dispatch(offers, false, ["codex"])(add, () => true), reason("not-configured"));
  assert.deepEqual(await dispatch(offers, true)(add, () => true), reason("debug-on"));
  assert.deepEqual(await dispatch(["pane.read"])(add, () => true), reason("unsupported"));
  assert.deepEqual(await dispatch([])(add, () => true), reason("unreachable"));
  assert.equal(await dispatch(offers)(add, () => false), undefined);
  assert.equal(await dispatch(offers)(add, () => {
    const live = liveAtSend;
    liveAtSend = false;
    return live;
  }), undefined);
  assert.deepEqual(sent, []);
  assert.deepEqual(await dispatch(offers)(add, () => true), { status: "unconfirmed" });
  settlement = { outcome: "ok", result: { status: "added", fingerprint: canary } };
  assert.deepEqual(await dispatch(offers)(add, () => true), { status: "unconfirmed" });
  assert.equal(sent.length, 2);
});

void test("a session that ends during a key write is not answered as turned away, so the page cannot read Not added", async (context) => {
  let now = 1_000_000;
  context.mock.method(Date, "now", () => now);
  const add = { balancer: "gemini", op: "add", key: ["AIzaSy", "Canary-Zq9vKx", "Wm4tRcJd2wXeHs8"].join("") } as const;
  const { reached, call } = await route(context, operator(now + 60_000), () => { now += 120_000; return { status: "added", fingerprint: "a".repeat(64) }; },
    undefined, createProviderKeysHandler as never, PROVIDER_KEYS_PATH);
  const status = await call({ origin }, "POST", JSON.stringify(add));
  assert.deepEqual(reached, [add]);
  // The page reads 400 and 403 as "Not added". The key was sent, so the answer is neither.
  assert.equal(status, 401);
});

void test("a Gemini key list that reads leaves no log line, and one that fails does", async (context) => {
  const logged: string[] = [];
  let answer = (): object => ({ status: "available", fingerprints: [] });
  const { call } = await route(context, operator(), () => answer(), logged, createProviderKeysHandler as never, PROVIDER_KEYS_PATH);
  const list = () => call({ origin }, "POST", JSON.stringify({ balancer: "gemini", op: "list" }));
  assert.equal(await list(), 200);
  assert.deepEqual(logged, []);
  answer = () => ({ status: "unavailable", reason: "unreachable" });
  assert.equal(await list(), 200);
  answer = () => { throw new Error("made-up failure"); };
  assert.equal(await list(), 503);
  assert.deepEqual(logged, ["provider keys: gemini list answered: unreachable", "provider keys: gemini list answered: failed"]);
});

void test("a paid key is refused like a Gemini key: no bearer token, no gateway without Claude, no debug output", async (context) => {
  const add = { balancer: "claude", op: "add", name: "work", key: ["sk", "ant", "made", "up", "Zq9vKxWm4tRcJd2wXeHs8"].join("-") } as const;
  const logged: string[] = [];
  const { reached, replies, call } = await route(context, operator(), () => ({ status: "added", fingerprint: "a".repeat(64) }), logged,
    createProviderKeysHandler as never, PROVIDER_KEYS_PATH);
  assert.equal(await call({ origin, authorization: "Bearer host-token" }, "POST", JSON.stringify(add)), 403);
  assert.equal(await call({ origin }, "POST", JSON.stringify({ ...add, name: "Not Allowed" })), 400);
  assert.equal(await call({ origin }, "POST", JSON.stringify({ ...add, balancer: "gemini" })), 400);
  assert.deepEqual(reached, []);
  assert.equal(await call({ origin }, "POST", JSON.stringify(add)), 200);
  assert.deepEqual(reached, [add]);
  assert.equal(`${replies.join()}${logged.join()}`.includes("Zq9vKx"), false);
  const dispatch = (balancers: readonly string[], debug: boolean) => createProviderKeysDispatch({
    relay: { gatewayNodeId: "gateway-node", balancers } as never, debugEnabled: () => debug,
    authority: () => ({ dispatch: () => assert.fail("sent") }) as never,
    uplink: () => ({ actionCapabilitiesFor: () => ["balancer.providerKeys"] as never }),
  });
  assert.deepEqual(await dispatch(["gemini"], false)(add, () => true), { status: "unavailable", reason: "not-configured" });
  assert.deepEqual(await dispatch(["claude"], true)(add, () => true), { status: "unavailable", reason: "debug-on" });
});

void test("the host sends neither balancer a key of another provider", async () => {
  const dispatch = createProviderKeysDispatch({
    relay: { gatewayNodeId: "gateway-node", balancers: ["claude", "gemini"] } as never, debugEnabled: () => false,
    authority: () => ({ dispatch: () => assert.fail("sent") }) as never,
    uplink: () => ({ actionCapabilitiesFor: () => ["balancer.providerKeys"] as never }),
  });
  const anthropic = ["sk", "ant", "made", "up", "0123456789"].join("-");
  assert.deepEqual(await dispatch({ balancer: "gemini", op: "add", key: anthropic }, () => true), { status: "unavailable", reason: "not-google-key" });
  assert.deepEqual(await dispatch({ balancer: "claude", op: "add", name: "work", key: "made-up-google-value-0123" }, () => true),
    { status: "unavailable", reason: "not-anthropic-key" });
});

void test("Codex's paid key goes to the gateway machine only where it has the Gemini balancer", async () => {
  const sent: unknown[] = [];
  const dispatch = (balancers: readonly string[]) => createProviderKeysDispatch({
    relay: { gatewayNodeId: "gateway-node", balancers } as never, debugEnabled: () => false,
    authority: () => ({ dispatch: (...args: unknown[]) => { sent.push(args[3]); return { kind: "sent", settled: Promise.resolve({ settlement: { outcome: "unknown" } }) }; } }) as never,
    uplink: () => ({ actionCapabilitiesFor: () => ["balancer.providerKeys"] as never }),
  });
  const list = { balancer: "codex", op: "list" } as const;
  assert.deepEqual(await dispatch(["codex"])(list, () => true), { status: "unavailable", reason: "not-configured" });
  assert.deepEqual(sent, []);
  await dispatch(["gemini"])(list, () => true);
  assert.deepEqual(await dispatch(["gemini"])({ balancer: "codex", op: "remove", name: "work" }, () => true), { status: "unconfirmed" });
  assert.equal(sent.length, 2);
});

void test("the host sends a Google sign-in only to a connector that can take it, with debug off, and still lists and removes", async () => {
  const steps = [{ balancer: "gemini", op: "add" }, { balancer: "gemini", op: "sign-in-code", attemptId: "a".repeat(22), code: "made-up-pasted-address" }] as const;
  for (const [debug, takes] of [[true, true], [false, false]] as const) {
    let sent = 0;
    const dispatch = createProviderAccountsDispatch({
      relay: { gatewayNodeId: "gateway-node", balancers: ["gemini"] } as never, usage: undefined, debugEnabled: () => debug, onAccountsAdded: () => undefined,
      authority: () => ({ dispatch: () => { sent += 1; return { kind: "refused" }; } }) as never,
      uplink: () => ({ actionCapabilitiesFor: () => ["balancer.accounts"] as never, takesGoogleSignIn: () => takes }),
    });
    for (const request of steps) assert.deepEqual(await dispatch(request, () => true), { status: "unavailable", reason: "unsafe-link" });
    assert.equal(sent, 0);
    await dispatch({ balancer: "gemini", op: "list" }, () => true);
    await dispatch({ balancer: "gemini", op: "remove", handle: "h".repeat(43) }, () => true);
    assert.equal(sent, 2);
  }
  const away = createProviderAccountsDispatch({
    relay: { gatewayNodeId: "gateway-node", balancers: ["gemini"] } as never, usage: undefined, debugEnabled: () => true, onAccountsAdded: () => undefined,
    authority: () => assert.fail("nothing is sent"), uplink: () => ({ actionCapabilitiesFor: () => [] }),
  });
  assert.deepEqual(await away(steps[0], () => true), { status: "unavailable", reason: "unreachable" });
});

/** A throwaway state folder whose record the pause reads, and the three dispatches over one stepped clock. */
async function movingHost(context: TestContext, settlement: () => object = () => ({ outcome: "ok", result: { status: "done" } })) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-gateway-pause-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".local", "state", "cairn"), { recursive: true, mode: 0o700 });
  const environment = { HOME: root };
  const clock = { now: 0 };
  const newPause = () => new GatewayPause({ paused: () => readGatewayWritesPaused(environment), now: () => clock.now });
  const pause = newPause();
  const sent: unknown[] = [];
  const wiring = {
    pause, relay: { gatewayNodeId: "gateway-node", balancers: ["codex", "claude", "gemini"] } as never, debugEnabled: () => false,
    authority: () => ({ dispatch: (...args: unknown[]) => {
      sent.push(args[3]);
      (args[4] as { onSent?: (id: string) => void }).onSent?.("fixture-send");
      return { kind: "sent", settled: Promise.resolve({ settlement: settlement() }) };
    } }) as never,
    uplink: () => ({ takesGoogleSignIn: () => true, actionCapabilitiesFor: () => ["balancer.accounts", "balancer.providerKeys", "balancer.gatewayEndpoints"] as never }),
  };
  const accounts = createProviderAccountsDispatch({ ...wiring, usage: undefined, onAccountsAdded: () => undefined });
  const keys = createProviderKeysDispatch(wiring);
  const endpoints = createProviderEndpointsDispatch(wiring);
  const handle = "a".repeat(43);
  const attemptId = "a".repeat(22);
  const writes = () => [
    accounts({ balancer: "codex", op: "add" }, () => true),
    accounts({ balancer: "claude", op: "sign-in-code", attemptId, code: "made-up" } as never, () => true),
    accounts({ balancer: "codex", op: "sign-in-status", attemptId }, () => true),
    accounts({ balancer: "claude", op: "remove", handle }, () => true),
    keys({ balancer: "codex", op: "remove", name: "work" }, () => true),
    endpoints({ balancer: "endpoints", op: "off", name: "local", revision: handle }, () => true),
  ];
  const move = (machineName: string) => recordOpenMove({ role: "gateways", machine: machineName, previousMachine: "old", by: "operator", how: "button" }, environment);
  return { environment, clock, pause, newPause, sent, accounts, keys, endpoints, writes, move };
}

void test("while the gateways move every write is refused and reads go on, and all works after done or went-back", async (context) => {
  for (const end of ["done", "went-back"] as const) {
    const { environment, sent, accounts, keys, endpoints, writes, move } = await movingHost(context);
    const entry = await move("new");
    for (const result of await Promise.all(writes())) assert.deepEqual(result, { status: "unavailable", reason: "moving" });
    assert.deepEqual(sent, []);
    await Promise.all([accounts({ balancer: "codex", op: "list" }, () => true), keys({ balancer: "gemini", op: "list" }, () => true),
      endpoints({ balancer: "endpoints", op: "list" }, () => true)]);
    assert.equal(sent.length, 3);
    if (end === "done") await recordMoveOutcome(entry, "started", environment);
    await recordMoveOutcome(entry, end, environment);
    await Promise.all(writes());
    assert.equal(sent.length, 9, end);
  }
});

void test("the pause is reached only once a lost write's deadline has passed, and after a restart once any write's could have", async (context) => {
  let settlement: object = { outcome: "unknown" };
  const { environment, clock, pause, newPause, keys, move } = await movingHost(context, () => settlement);
  assert.deepEqual(await pause.state(), { state: "none", waitingOn: [] });
  clock.now = 100_000;
  await keys({ balancer: "codex", op: "remove", name: "work" }, () => true);
  settlement = { outcome: "refused", reason: "budget-expired" };
  await createProviderAccountsDispatch({ pause, usage: undefined, onAccountsAdded: () => undefined,
    relay: { gatewayNodeId: "gateway-node", balancers: ["claude"] } as never,
    authority: () => ({ dispatch: () => ({ kind: "sent", settled: Promise.resolve({ settlement }) }) }) as never,
    uplink: () => ({ actionCapabilitiesFor: () => ["balancer.accounts"] as never }),
  })({ balancer: "claude", op: "remove", handle: "a".repeat(43) }, () => true);
  settlement = { outcome: "ok", result: { status: "unconfirmed" } };
  await createProviderEndpointsDispatch({ pause, relay: { gatewayNodeId: "gateway-node", balancers: ["gemini"] } as never,
    authority: () => ({ dispatch: () => ({ kind: "sent", settled: Promise.resolve({ settlement }) }) }) as never,
    uplink: () => ({ actionCapabilitiesFor: () => ["balancer.gatewayEndpoints"] as never }),
  })({ balancer: "endpoints", op: "off", name: "local", revision: "a".repeat(43) }, () => true);
  const entry = await move("this");
  await recordMoveOutcome(entry, "started", environment);
  assert.deepEqual(await pause.state(), { state: "waiting", waitingOn: ["keys", "accounts", "endpoints"] });
  clock.now += 55_999;
  assert.deepEqual((await pause.state()).state, "waiting");
  clock.now += 1;
  assert.deepEqual(await pause.state(), { state: "reached", waitingOn: [] });
  const restarted = newPause();
  assert.deepEqual(await restarted.state(), { state: "waiting", waitingOn: ["restart"] });
  clock.now += 61_000;
  assert.deepEqual(await restarted.state(), { state: "reached", waitingOn: [] });
});

void test("an ok does not end a hold: a write sent before the move is waited for until its time is over", async (context) => {
  const answer = Promise.withResolvers<object>();
  const sentOn = Promise.withResolvers<void>();
  const { clock, pause, move } = await movingHost(context);
  clock.now = 100_000;
  const write = createProviderAccountsDispatch({ pause, usage: undefined, onAccountsAdded: () => undefined,
    relay: { gatewayNodeId: "gateway-node", balancers: ["claude"] } as never,
    authority: () => ({ dispatch: () => { sentOn.resolve(); return { kind: "sent", settled: answer.promise }; } }) as never,
    uplink: () => ({ actionCapabilitiesFor: () => ["balancer.accounts"] as never }),
  })({ balancer: "claude", op: "remove", handle: "a".repeat(43) }, () => true);
  await sentOn.promise;
  await move("new");
  assert.deepEqual(await pause.state(), { state: "waiting", waitingOn: ["accounts"] });
  answer.resolve({ settlement: { outcome: "ok", result: { status: "done" } } });
  await write;
  assert.deepEqual(await pause.state(), { state: "waiting", waitingOn: ["accounts"] });
  clock.now += 46_000;
  assert.deepEqual(await pause.state(), { state: "reached", waitingOn: [] });
});

void test("a provider key refused before send leaves no gateway move hold", async context => {
  const { clock, pause, move } = await movingHost(context);
  clock.now = 100_000;
  const dispatch = createProviderKeysDispatch({
    pause, relay: { gatewayNodeId: "gateway-node", balancers: ["gemini"] } as never,
    debugEnabled: () => false,
    authority: () => ({ dispatch: () => ({ kind: "dispatched", settled: Promise.resolve({
      settlement: { outcome: "refused", cause: "operator-session-required" },
    }) }) }) as never,
    uplink: () => ({ actionCapabilitiesFor: () => ["balancer.providerKeys"] as never }),
  });
  assert.equal(await dispatch({ balancer: "codex", op: "remove", name: "work" }, () => true), undefined);
  await move("this");
  assert.deepEqual(await pause.state(), { state: "reached", waitingOn: [] });
});

void test("a list the gateways can't give while they move says they are moving, and a list they can give shows", async (context) => {
  let settlement: object = { outcome: "unknown" };
  const { environment, accounts, keys, endpoints, move } = await movingHost(context, () => settlement);
  const lists = () => Promise.all([accounts({ balancer: "codex", op: "list" }, () => true), keys({ balancer: "gemini", op: "list" }, () => true),
    endpoints({ balancer: "endpoints", op: "list" }, () => true)]);
  const failed = { status: "unavailable", reason: "read-failed" };
  assert.deepEqual(await lists(), [failed, failed, failed]);
  const entry = await move("new");
  const moving = { status: "unavailable", reason: "moving" };
  assert.deepEqual(await lists(), [moving, moving, moving]);
  // While the roles change, the old machine has no gateway in its record and answers keys and endpoints "not-configured".
  settlement = { outcome: "ok", result: { status: "unavailable", reason: "not-configured" } };
  assert.deepEqual(await lists(), [moving, moving, moving]);
  settlement = { outcome: "ok", result: { status: "available" } };
  const shown = { status: "available" };
  assert.deepEqual(await lists(), [shown, shown, shown]);
  await recordMoveOutcome(entry, "went-back", environment);
  settlement = { outcome: "unknown" };
  assert.deepEqual(await lists(), [failed, failed, failed]);
});

void test("a pause that can't be worked out answers waiting on \"unread\", never reached", async () => {
  const failure = new Error("made up");
  const sent: unknown[] = [];
  const reported: Error[] = [];
  const handler = gatewayPauseDisposition({ pause: { state: () => Promise.reject(failure) } as never, onError: (error) => reported.push(error) });
  assert.ok(handler.kind === "handler");
  await handler.handle({ type: "gateway.pause.request", requestId: "ask" }, { send: (frame: unknown) => sent.push(frame) } as never);
  assert.deepEqual(sent, [{ type: "gateway.pause.result", requestId: "ask", state: "waiting", waitingOn: ["unread"] }]);
  assert.equal(reported[0]?.cause, failure);
});

void test("a panel write the host refuses to send holds nothing", async (context) => {
  const { clock, pause, move } = await movingHost(context);
  clock.now = 100_000;
  await createProviderAccountsDispatch({ pause, usage: undefined, onAccountsAdded: () => undefined,
    relay: { gatewayNodeId: "gateway-node", balancers: ["claude"] } as never,
    authority: () => ({ dispatch: () => ({ kind: "refused", reason: "unreachable" }) }) as never,
    uplink: () => ({ actionCapabilitiesFor: () => ["balancer.accounts"] as never }),
  })({ balancer: "claude", op: "remove", handle: "a".repeat(43) }, () => true);
  await move("new");
  assert.deepEqual(await pause.state(), { state: "reached", waitingOn: [] });
});

void test("a damaged host record never reads as reached, and writes stay refused", async (context) => {
  const { environment, clock, pause, keys, sent } = await movingHost(context);
  await writeFile(resolveHostRecordPaths(environment).recordPath, "{ damaged", { mode: 0o600 });
  clock.now = 100_000;
  assert.deepEqual(await pause.state(), { state: "waiting", waitingOn: ["unread"] });
  assert.deepEqual(await keys({ balancer: "codex", op: "remove", name: "work" }, () => true), { status: "unavailable", reason: "moving" });
  assert.deepEqual(sent, []);
});

void test("the Grok models route requires an operator and lists only served models while the account is active", async (context) => {
  const answers = new Map<string, "served" | "not-served" | "unreadable">([["grok-4.7", "served"], ["grok-5-beta", "not-served"]]);
  let accountReply: unknown = { status: "grok", handle: "h".repeat(43), accountState: "active" };
  let capabilities: readonly string[] = ["agent.paid-model.read"];
  let relay: { gatewayNodeId: string; balancers: string[] } | undefined = { gatewayNodeId: "gateway-node", balancers: ["gemini"] };
  const asked: unknown[] = [];
  const run = () => createGrokModelsDispatch({
    relay: relay as never,
    listGrok: () => Promise.resolve(accountReply as never),
    readPaidModel: (_nodeId, payload) => {
      asked.push(payload);
      return Promise.resolve({ answer: answers.get(payload.model ?? "") ?? "not-served", route: { label: "paid-grok", revision: "a".repeat(64) } });
    },
    uplink: () => ({ actionCapabilitiesFor: () => capabilities as never }),
    onDiagnostic: () => undefined,
  })(() => true);
  relay = undefined;
  assert.deepEqual(await run(), { status: "unavailable", reason: "not-configured" });
  relay = { gatewayNodeId: "gateway-node", balancers: ["gemini"] };
  accountReply = { status: "grok", handle: "h".repeat(43), accountState: "grok-not-claimed" };
  assert.deepEqual(await run(), { status: "unavailable", reason: "not-ready" });
  assert.deepEqual(asked, []);
  accountReply = { status: "grok", handle: "h".repeat(43), accountState: "active" };
  capabilities = [];
  assert.deepEqual(await run(), { status: "unavailable", reason: "unreachable" });
  capabilities = ["balancer.accounts"];
  assert.deepEqual(await run(), { status: "unavailable", reason: "unsupported" });
  capabilities = ["agent.paid-model.read"];
  assert.deepEqual(await run(), { status: "available", models: ["grok-4.7"] });
  assert.deepEqual(asked, [{ name: "grok", model: "grok-4.7" }, { name: "grok", model: "grok-5-beta" }]);
  answers.set("grok-5-beta", "served");
  assert.deepEqual(await run(), { status: "available", models: ["grok-4.7", "grok-5-beta"] });
  answers.set("grok-4.7", "unreadable");
  assert.deepEqual(await run(), { status: "available", models: ["grok-5-beta"] });
  answers.set("grok-5-beta", "unreadable");
  assert.deepEqual(await run(), { status: "unavailable", reason: "read-failed" });
  answers.set("grok-4.7", "served");
  answers.set("grok-5-beta", "not-served");
  const { replies, call } = await route(context, operator(), () => undefined, [], (cfg, _dispatch, verifier) =>
    createGrokModelsHandler(cfg, () => run(), verifier), GROK_MODELS_PATH);
  assert.equal(await call({ origin }, "GET", "{}"), 403);
  assert.equal(await call({ origin: "https://localhost:9443" }, "POST", "{}"), 403);
  assert.equal(await call({ origin, authorization: "Bearer host-token" }, "POST", "{}"), 403);
  assert.equal(await call({ origin }, "POST", "{}"), 200);
  assert.deepEqual(JSON.parse(replies.at(-1)!), { status: "available", models: ["grok-4.7"] });
  relay = { gatewayNodeId: "gateway-node", balancers: ["claude"] };
  assert.deepEqual(await run(), { status: "unavailable", reason: "not-configured" });
});
