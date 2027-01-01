import assert from "node:assert/strict";
import { LOCAL_SIGN_IN_HEADER } from "@cairn/contract";
import { createServer, request as httpRequest } from "node:http";
import test, { type TestContext } from "node:test";
import { LINEAR_TICKET_PATH, linearTicketResponseSchema, type LinearTicket } from "@cairn/contract";
import { exportJWK, generateKeyPair, createLocalJWKSet, SignJWT } from "jose";
import type { AccessAssertionVerifier } from "../src/access/index.ts";
import { KeptReads } from "../src/operator-lookup.ts";
import { chooseTicketConnection, createLinearTicketHandler, createTicketLookUp, type LookUpTicket, type TicketRead } from "../src/linear-ticket-lookup.ts";
import { LinearTeamKeys } from "../src/linear-team-keys.ts";
import { ACCESS_AUDIENCE_TAG, ACCESS_TEAM_DOMAIN, ALLOWED_ORIGIN, UNTRUSTED_ORIGIN, VALID_TOKEN, closeTestSidecar, sidecarConfig, startHandshakeTestSidecar, startLocalSignInTestSidecar, localPageCredentials } from "./helpers.mts";

const ticket: LinearTicket = { key: "CAI-1", title: "One", status: { name: "Todo", category: "unstarted" }, project: null, updatedAt: "2026-12-05T12:00:00.000Z" };
const SCOPE = { holder: "work", context: "cairn" };
const running = () => new AbortController().signal;
const found: TicketRead = { kind: "read", ticket, earlierKeys: [], project: null };

async function startRoute(context: TestContext, accessKeySet?: ReturnType<typeof createLocalJWKSet>) {
  const asked: string[] = [];
  const lookUp: LookUpTicket = (key) => {
    asked.push(key);
    return Promise.resolve(() => ({ outcome: "read", ticket, readAt: "2026-12-05T12:00:01.000Z" }));
  };
  const routes = { linearTickets: { lookUp, diagnostics: () => {} } };
  const handle = accessKeySet === undefined
    ? await startLocalSignInTestSidecar(context, routes)
    : await startHandshakeTestSidecar(sidecarConfig({ access: true }), { ...routes, accessKeySet });
  if (accessKeySet !== undefined) context.after(() => closeTestSidecar(handle));
  return { asked, handle };
}

async function startLocalRoute(context: TestContext) {
  const { asked, handle } = await startRoute(context);
  const { origin, signIn } = await localPageCredentials(handle.address.port, VALID_TOKEN);
  const headers = { [LOCAL_SIGN_IN_HEADER]: signIn, origin };
  const post = (extra: Record<string, string>, body = JSON.stringify({ key: "cai-1" })): RequestInit =>
    ({ method: "POST", headers: { ...headers, "content-type": "application/json", ...extra }, body });
  return { asked, url: origin + LINEAR_TICKET_PATH, headers, post };
}

void test("an operator's POST from an allowed origin is answered for the normalized key, uncached and unsniffed", async (context) => {
  const { asked, url, post } = await startLocalRoute(context);
  const reply = await fetch(`${url}?fresh`, post({}));
  assert.deepEqual([reply.status, reply.headers.get("cache-control"), reply.headers.get("x-content-type-options")], [200, "no-store", "nosniff"]);
  assert.equal(linearTicketResponseSchema.parse(await reply.json()).outcome, "read");
  assert.deepEqual(asked, ["CAI-1"]);
});

void test("a GET, a foreign or missing Origin, a lane's token and a body that names no ticket key are refused with no lookup", async (context) => {
  const { asked, url, headers, post } = await startLocalRoute(context);
  const noOrigin = post({});
  delete (noOrigin.headers as Record<string, string>).origin;
  const rows: readonly (readonly [string, RequestInit, number])[] = [
    ["GET", { headers }, 405],
    ["foreign origin", post({ origin: UNTRUSTED_ORIGIN }), 403],
    ["missing origin", noOrigin, 403],
    ["a lane's token", { ...post({}), headers: { origin: headers.origin, "content-type": "application/json", authorization: "Bearer lane-credential" } }, 403],
    ["not a ticket key", post({}, JSON.stringify({ key: "not-a-ticket" })), 400],
    ["an extra field", post({}, JSON.stringify({ key: "CAI-1", connection: "work" })), 400],
    ["not JSON", post({}, "CAI-1"), 400],
  ];
  const statuses = [];
  for (const [name, init] of rows) statuses.push([name, (await fetch(url, init)).status]);
  assert.deepEqual(statuses, rows.map(([name, , status]) => [name, status]));
  assert.deepEqual(asked, []);
});

void test("an automation's Access assertion is refused with no lookup", async (context) => {
  const keys = await generateKeyPair("RS256");
  const accessKeySet = createLocalJWKSet({ keys: [{ ...await exportJWK(keys.publicKey), kid: "team", alg: "RS256" }] });
  const assertion = await new SignJWT({ type: "app", common_name: "automation", sub: "" }).setProtectedHeader({ alg: "RS256", kid: "team", typ: "JWT" })
    .setIssuer(`https://${ACCESS_TEAM_DOMAIN}`).setAudience(ACCESS_AUDIENCE_TAG).setIssuedAt().setExpirationTime("1h").sign(keys.privateKey);
  const { asked, handle } = await startRoute(context, accessKeySet);
  const url = `http://${handle.address.host}:${handle.address.port}${LINEAR_TICKET_PATH}`;
  const reply = await fetch(url, { method: "POST", headers: { "cf-access-jwt-assertion": assertion, origin: ALLOWED_ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ key: "CAI-1" }) });
  assert.deepEqual([reply.status, asked], [403, []]);
});

void test("an operator who signs out while the body arrives or while the read runs gets 403, with no read sent or no facts", async (context) => {
  const rows = [["while the body arrives", []], ["while the read runs", ["CAI-1"]]] as const;
  for (const [when, expected] of rows) {
    let signedOut = false;
    const checked = Promise.withResolvers<void>();
    const operatorAccess = { get expiresAt() { checked.resolve(); return signedOut ? 0 : Number.MAX_SAFE_INTEGER; } };
    // Stands in for Cloudflare Access, so the session can end at a chosen point of one request.
    const verifier = { verify: () => Promise.resolve({ kind: "identity", operatorAccess }) } as unknown as AccessAssertionVerifier;
    const asked: string[] = [];
    const handle = createLinearTicketHandler(sidecarConfig({ access: true }), { diagnostics: () => {}, lookUp: (key) => {
      asked.push(key);
      signedOut = true;
      return Promise.resolve(() => ({ outcome: "read", ticket, readAt: "2026-12-05T12:00:01.000Z" }));
    } }, verifier);
    const server = createServer((request, response) => void handle(request, response));
    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
    context.after(() => server.close());
    const { port } = server.address() as { port: number };
    const sent = httpRequest({ host: "127.0.0.1", port, path: LINEAR_TICKET_PATH, method: "POST", headers: { origin: ALLOWED_ORIGIN, "content-type": "application/json" } });
    const reply = new Promise<Readonly<{ status: number | undefined; body: string }>>((resolve, reject) => {
      sent.on("error", reject).on("response", (response) => {
        let body = "";
        response.on("data", (chunk) => { body += String(chunk); }).on("end", () => resolve({ status: response.statusCode, body }));
      });
    });
    sent.write('{"key":');
    await checked.promise;
    if (when === "while the body arrives") signedOut = true;
    sent.end('"CAI-1"}');
    const { status, body } = await reply;
    assert.deepEqual([status, body.includes(ticket.title), asked], [403, false, expected], when);
  }
});

void test("the team list alone decides which connection reads, or why none does", async () => {
  const keys = new LinearTeamKeys(() => {});
  const reader = { readTicket: () => Promise.resolve(found) };
  const teams = (workspace: string, ...teamKeys: string[]) => ({ readTeamKeys: () => Promise.resolve({ kind: "read" as const, workspace, teamKeys }) });
  await keys.read("first", teams("cairn", "CAI", "BOTH"), running());
  await keys.read("same-workspace", teams("cairn", "CAI", "ONLY"), running());
  await keys.read("other", teams("elsewhere", "BOTH"), running());
  const connections = ["first", "same-workspace", "other"].map((id) => [id, reader] as const);
  const chosen = (teamKey: string, settled = true, list: readonly (readonly [string, object])[] = connections) => {
    const choice = chooseTicketConnection(list, settled, keys, teamKey);
    return "refusal" in choice ? choice.refusal : choice.scope.holder;
  };
  assert.deepEqual(
    [chosen("CAI"), chosen("ONLY"), chosen("BOTH"), chosen("NONE"), chosen("CAI", false), chosen("CAI", true, [...connections, ["unread", reader]])],
    ["first", "same-workspace", "shared-team", "not-connected", "not-ready", "not-ready"],
  );
});

void test("identical requests share one read, and the answer is kept until its time is up", async () => {
  let now = 1_000;
  const reads = new KeptReads<string>(60_000, () => now);
  let count = 0;
  const answer = Promise.withResolvers<void>();
  const read = async () => {
    count += 1;
    await answer.promise;
    return { value: `read ${count}`, keep: true };
  };
  const ask = () => reads.read(SCOPE, "CAI-1", read, running());
  const both = Promise.all([ask(), ask()]);
  now = 5_000;
  answer.resolve();
  assert.deepEqual((await both).map((kept) => [kept?.value, kept?.readAt]), [["read 1", 5_000], ["read 1", 5_000]]);
  now = 64_999;
  assert.equal((await ask())?.value, "read 1");
  now = 65_000;
  assert.equal((await ask())?.value, "read 2");
});

void test("a successful lookup supplies its project and connection when settled", async () => {
  const project = { id: "project-id", slugId: "sample-project", link: {} };
  const lookUp = createTicketLookUp({ reads: new KeptReads<TicketRead>(60_000), shutdown: running(), diagnostics: assert.fail,
    choose: () => ({ scope: SCOPE, reader: { readTicket: () => Promise.resolve({ ...found, project }) } }) });
  const seen: unknown[] = [];
  const settle = await lookUp("TEST-1");
  assert.deepEqual(seen, []);
  assert.equal(settle((value, connection) => seen.push([value, connection])).outcome, "read");
  assert.deepEqual(seen, [[project, SCOPE.holder]]);
});

void test("a failed read is not kept, and a ticket in another workspace never takes a kept answer", async () => {
  const reads = new KeptReads<TicketRead>(60_000);
  const lookUpWith = (workspace: string, replies: TicketRead[]) => createTicketLookUp({
    reads, shutdown: running(), diagnostics: () => {},
    choose: () => ({ scope: { holder: "work", context: workspace }, reader: { readTicket: () => Promise.resolve(replies.shift()!) } }),
  });
  const lookUp = lookUpWith("cairn", [{ kind: "failed", reason: "http-500" }, found]);
  const first = (await lookUp("CAI-1"))();
  const second = (await lookUp("CAI-1"))();
  const moved = (await lookUpWith("elsewhere", [{ kind: "not-found" }])("CAI-1"))();
  assert.deepEqual([first, second.outcome, moved], [{ outcome: "refused", reason: "failed" }, "read", { outcome: "refused", reason: "not-found" }]);
});

void test("a forgotten connection releases both waiting callers with no facts before its read ends, and keeps nothing", async () => {
  const reads = new KeptReads<TicketRead>(60_000);
  const answer = Promise.withResolvers<TicketRead>();
  let calls = 0;
  const lookUp = createTicketLookUp({
    reads, shutdown: running(), diagnostics: () => {},
    choose: () => ({ scope: SCOPE, reader: { readTicket: () => { calls += 1; return calls === 1 ? answer.promise : Promise.resolve(found); } } }),
  });
  const waiting = Promise.all([lookUp("CAI-1"), lookUp("CAI-1")]);
  let ended = false;
  const forgotten = reads.forget(SCOPE.holder).then(() => { ended = true; });
  const replies = (await waiting).map((settle) => settle());
  const beforeItEnded = ended;
  answer.resolve(found);
  await forgotten;
  await lookUp("CAI-1");
  const refusal = { outcome: "refused", reason: "failed" };
  assert.deepEqual([replies, beforeItEnded, ended, calls], [[refusal, refusal], false, true, 2]);
});

void test("an answer decided before its connection was forgotten shows no facts after", async () => {
  let now = 5_000;
  const reads = new KeptReads<TicketRead>(60_000, () => now);
  const lookUp = createTicketLookUp({ reads, shutdown: running(), diagnostics: () => {}, choose: () => ({ scope: SCOPE, reader: { readTicket: () => Promise.resolve(found) } }) });
  const settle = await lookUp("CAI-1");
  now = 9_000;
  assert.deepEqual(settle(), { outcome: "read", ticket, readAt: "1970-01-01T00:00:05.000Z" });
  await reads.forget(SCOPE.holder);
  assert.deepEqual(settle(), { outcome: "refused", reason: "failed" });
});

void test("a stopping host releases waiting callers, aborts their read and starts no other", async () => {
  const stopping = new AbortController();
  let calls = 0;
  let aborted = false;
  const lookUp = createTicketLookUp({
    reads: new KeptReads<TicketRead>(60_000), shutdown: stopping.signal, diagnostics: () => {},
    choose: () => ({ scope: SCOPE, reader: { readTicket: (_key, signal) => {
      calls += 1;
      signal.addEventListener("abort", () => { aborted = true; });
      return new Promise<TicketRead>(() => {});
    } } }),
  });
  const waiting = lookUp("CAI-1");
  stopping.abort();
  const released = (await waiting)();
  const later = (await lookUp("CAI-2"))();
  const unavailable = { outcome: "refused", reason: "unavailable" };
  assert.deepEqual([released, later, aborted, calls], [unavailable, unavailable, true, 1]);
});
