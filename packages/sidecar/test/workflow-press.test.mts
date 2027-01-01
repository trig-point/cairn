import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { before, type TestContext } from "node:test";
import {
  CHANGE_GITHUB_APP, GITHUB_WEB_ORIGIN, GITHUB_WORKFLOW_PUSH_CALLBACK_PATH, LOCAL_SIGN_IN_END_PATH, LOCAL_SIGN_IN_HEADER,
  PERSON_CHECK_CHALLENGE_MS, PERSON_CHECK_DAMAGED, PERSON_CHECK_FILE_NAME, PERSON_CHECK_PATH, PERSON_CHECK_PROOF_HEADER, PERSON_CHECK_WAIT_MS, PROTOCOL_VERSION_MAX,
  SEND_WORKFLOW_CHANGE, type AskOperation, type StoredWorkflowChange,
} from "@cairn/contract";
import {
  WORKFLOW_CHANGE_DISCARD_API_PATH, WORKFLOW_CHANGE_HAND_BACK_API_PATH, WORKFLOW_CHANGE_PRESS_API_PATH, WORKFLOW_CHANGE_REMOVED_API_PATH,
  WORKFLOW_CHANGE_RETURN_API_PATH, WORKFLOW_CHANGE_VIEW_API_PATH, WORKFLOW_CHANGES_API_PATH,
} from "@cairn/contract/workflow-change-view";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { operatorAskDisposition } from "../src/operator-asks.ts";
import { personCheckContentDigest } from "../src/person-check-http.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { createWorkflowChangeRoute } from "../src/workflow-change-route.ts";
import type { LookUpWorkflowChange } from "../src/workflow-change-view.ts";
import { workflowChangeDisposition } from "../src/workflow-changes.ts";
import { composeWorkflowChanges, readOperator } from "../src/workflow-press-compose.ts";
import { readPresses } from "../src/workflow-press-store.ts";
import { WORKFLOW_PRESS_LIMIT_MS, WorkflowPresses } from "../src/workflow-press.ts";
import { ACCESS_AUDIENCE_TAG, ACCESS_TEAM_DOMAIN, ALLOWED_ORIGIN, closeTestSidecar, localPageCredentials, sidecarConfig, startHandshakeTestSidecar, startLocalSignInTestSidecar, UNTRUSTED_ORIGIN, VALID_TOKEN } from "./helpers.mts";
import { softwareKey } from "./support/person-check-key.mts";

const OPERATOR = "operator@cairn.invalid";
const HEAD = "a".repeat(40);
const MADE = "b".repeat(40);
const PATH = ".github/workflows/ci.yml";
const SECRETS = ["planted-code", "planted-client-secret", "planted-right", "planted-token"];
const [CODE, CLIENT_SECRET, RIGHT, TOKEN] = SECRETS as [string, string, string, string];
const APP = { clientId: "Iv1.client", clientSecret: CLIENT_SECRET };
const REFUSE_DELETION = ["DELETE /applications/Iv1.client/grant", () => new Response(null, { status: 422 })] as const;
const change: StoredWorkflowChange = {
  id: "change-1", version: 1, state: "open", updatedAt: "2026-12-27T20:00:00.000Z", ownerName: "lane-one",
  repository: "trig-point/tare", branch: "agent/ci", head: HEAD, title: "Planted title", files: [{ path: PATH, change: "changed", text: "on: push" }],
};

let keySet: JWTVerifyGetKey;
let signIn: (email?: string) => Promise<Record<string, string>>;
before(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  keySet = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: "test", alg: "RS256", use: "sig" }] });
  signIn = async (email = OPERATOR) => ({ "cf-access-jwt-assertion": await new SignJWT({ type: "app", email }).setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer(`https://${ACCESS_TEAM_DOMAIN}`).setAudience(ACCESS_AUDIENCE_TAG).setIssuedAt().setExpirationTime("1h").sign(privateKey) });
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const answers = new Map<string, () => Response>(Object.entries({
  "POST /login/oauth/access_token": () => json({ access_token: RIGHT, expires_in: 28_800 }),
  "GET /user": () => json({ id: 4242, login: "operator" }),
  "GET /user/installations": () => json({ installations: [{ id: 1 }] }),
  "GET /user/installations/1/repositories": () => json({ repositories: [{ id: 9, full_name: "trig-point/tare" }] }),
  "GET /repos/trig-point/tare": () => json({ id: 9, default_branch: "main" }),
  "GET /repos/trig-point/tare/rules/branches/agent%2Fci": () => json([]),
  "GET /repos/trig-point/tare/branches/agent%2Fci": () => json({ protected: false, commit: { sha: HEAD } }),
  "POST /graphql": () => json({ data: { createCommitOnBranch: { commit: { oid: MADE } } } }),
  "DELETE /applications/Iv1.client/grant": () => new Response(null, { status: 204 }),
}));

function github() {
  const played = { calls: [] as string[], said: [] as string[], verifier: "", press: new AbortController(), commit: async () => {},
    /** Replaces one answer. */
    answer: new Map<string, () => Response>(), broken: false, app: APP, timers: new Set<() => void>() };
  const dependencies = {
    fetch: (async (input: unknown, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${new URL(String(input)).pathname}`;
      init?.signal?.throwIfAborted();
      played.calls.push(key);
      if (key === "POST /login/oauth/access_token") played.verifier = (JSON.parse(init!.body as string) as { code_verifier: string }).code_verifier;
      if (key === "POST /graphql") await played.commit();
      init?.signal?.throwIfAborted();
      return (played.answer.get(key) ?? answers.get(key)!)();
    }) as typeof fetch,
    now: () => Date.parse("2026-12-28T12:00:00.000Z"),
    deadline: (milliseconds: number) => {
      if (milliseconds !== WORKFLOW_PRESS_LIMIT_MS) return new AbortController().signal;
      if (played.broken) throw new Error("no deadline");
      return played.press.signal;
    },
    diagnostics: (message: string) => { played.said.push(message); },
  };
  return { played, dependencies };
}

async function host(context: TestContext, local = false, webPersonCheck = false) {
  const directory = await mkdtemp(join(tmpdir(), "workflow-press-"));
  const origin = local ? undefined : ALLOWED_ORIGIN;
  const changes = workflowChangeDisposition({ path: join(directory, "changes-store"), hosted: true,
    feed: { getRoster: () => [] }, identities: undefined as never, onError: error => { throw error; } });
  const asks = operatorAskDisposition(join(directory, "asks-store"), ALLOWED_ORIGIN);
  context.after(async () => { changes.close(); asks.close(); await rm(directory, { recursive: true, force: true }); });
  const hand = (next: StoredWorkflowChange) => changes.database()!.prepare(
    "INSERT INTO changes (id, owner, record) VALUES (?, 'owner', ?) ON CONFLICT(id) DO UPDATE SET record = excluded.record").run(next.id, JSON.stringify(next));
  hand(change);
  const lookup = { wait: () => Promise.resolve() };
  const lookUp: LookUpWorkflowChange = async asked => {
    await lookup.wait();
    return () => ({ outcome: "view", view: {
      digest: `digest of ${asked.title}`, repositoryNumber: 9, commitMessage: asked.title,
    } as never });
  };
  const { played, dependencies } = github();
  const open = () => new WorkflowPresses({
    database: () => changes.database(), changes, lookUp, origin, dependencies, timeZone: "America/New_York",
    app: () => Promise.resolve(played.app), account: () => Promise.resolve({ id: 4242, login: "operator" }),
    asks: { post: (id, title, body) => asks.postPressAsk({ id, machine: "host", title, body }), withdraw: id => asks.withdrawCommandAsk(id) },
    diagnostics: (message) => { played.said.push(String(message)); },
    timer: (expire) => {
      played.timers.add(expire);
      return () => { played.timers.delete(expire); };
    },
  });
  let presses = open();
  const config = sidecarConfig({ access: !local, authToken: VALID_TOKEN });
  const clock = { now: dependencies.now() };
  const personCheckPath = join(directory, PERSON_CHECK_FILE_NAME);
  const route = () => createWorkflowChangeRoute({ origin, changes, presses, lookUp, diagnostics: message => { played.said.push(String(message)); } });
  let current = route();
  const workflowChanges: typeof current = (request, response, verifier) => current(request, response, verifier);
  if (local) await writeFile(join(directory, "index.html"), "<!doctype html><title>Test web build</title>");
  const sidecar = local
    ? await startLocalSignInTestSidecar(context, { workflowChanges }, { ...config, webBuildDirectory: directory })
    : await startHandshakeTestSidecar({ ...config, access: { ...config.access!, operatorEmail: OPERATOR } }, {
      accessKeySet: keySet, workflowChanges, ...(webPersonCheck ? { personWebOrigin: ALLOWED_ORIGIN,
        localSignIns: { path: join(directory, "sign-ins.json"), personCheckPath, now: () => clock.now } } : {}),
    });
  if (!local) context.after(() => closeTestSidecar(sidecar));
  const localPage = () => localPageCredentials(sidecar.address.port, VALID_TOKEN);
  const browser = local ? await localPage() : undefined;
  const browserHeaders = browser === undefined ? await signIn() : { [LOCAL_SIGN_IN_HEADER]: browser.signIn };
  const base = browser?.origin ?? `http://${sidecar.address.host}:${String(sidecar.address.port)}`;
  const seen: string[] = [];
  const call = async (path: string, body?: object, headers?: Record<string, string>) => {
    const sent = { origin: browser?.origin ?? ALLOWED_ORIGIN, "content-type": "application/json",
      ...headers ?? browserHeaders };
    const response = await fetch(base + path, { redirect: "manual", headers: sent, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
    const answer = { status: response.status, location: response.headers.get("location"), referrer: response.headers.get("referrer-policy"), text: await response.text() };
    seen.push(answer.location ?? "", answer.text);
    return answer;
  };
  const press = async (digest = "digest of Planted title") => {
    const { text } = await call(WORKFLOW_CHANGE_PRESS_API_PATH, { id: "change-1", version: 1, digest });
    return JSON.parse(text) as { outcome: string; url?: string; reason?: string };
  };
  const comeBack = async (url: string, headers?: Record<string, string>) => {
    const state = new URL(url).searchParams.get("state")!;
    const answer = await call(`${GITHUB_WORKFLOW_PUSH_CALLBACK_PATH}?code=${CODE}&state=${state}`, undefined, headers);
    return answer;
  };
  const records = () => readPresses(changes.database()!);
  const posted = () => asks.openDatabase()!.prepare("SELECT record FROM asks ORDER BY rowid").all()
    .map(row => JSON.parse(String(row.record)) as { id: string; title: string; body: string; status: string });
  const exchanges = () => played.calls.filter(key => key === "POST /login/oauth/access_token").length;
  return { played, dependencies, changes, asks, hand, call, press, comeBack, records, posted, exchanges, seen, base, localPage, browserHeaders, clock, lookup, personCheckPath, presses: () => presses,
    restart: () => { presses = open(); current = route(); presses.recover(); } };
}

const pressFields = { id: change.id, version: change.version, digest: "digest of Planted title" };
const confirmAgain = { outcome: "refused", reason: "Confirm again to send." };
const changeMoved = { outcome: "refused", reason: "The change differs from the one shown. Reload the page." };

async function hostedConfirmation(context: TestContext) {
  const at = await host(context, false, true);
  const device = softwareKey(ALLOWED_ORIGIN);
  const ask = async (fields: object) => {
    const { status, text } = await at.call(PERSON_CHECK_PATH, fields);
    assert.equal(status, 200);
    const reply = JSON.parse(text) as { outcome: string; id: string; options: { challenge: string } };
    assert.equal(reply.outcome, "challenge");
    return reply;
  };
  const register = { action: "register-web-key" };
  const registration = await ask(register);
  const saved = await at.call(PERSON_CHECK_PATH, { ...register,
    proof: { id: registration.id, response: device.registration(registration.options.challenge) } });
  assert.deepEqual([saved.status, JSON.parse(saved.text)], [200, { outcome: "verified" }]);
  at.clock.now += PERSON_CHECK_WAIT_MS;
  const begin = context.mock.method(at.presses(), "begin");
  const confirm = async (fields = pressFields, action = SEND_WORKFLOW_CHANGE, verified = true) => {
    const reply = await ask({ action, content: personCheckContentDigest(fields) });
    return JSON.stringify({ id: reply.id, response: device.assertion(reply.options.challenge, ALLOWED_ORIGIN, verified) });
  };
  const send = async (proof?: string, fields = pressFields) => {
    const response = await at.call(WORKFLOW_CHANGE_PRESS_API_PATH, fields,
      proof === undefined ? undefined : { ...at.browserHeaders, [PERSON_CHECK_PROOF_HEADER]: proof });
    assert.equal(response.status, 200);
    const { outcome, reason } = JSON.parse(response.text) as { outcome: string; reason?: string };
    return reason === undefined ? { outcome } : { outcome, reason };
  };
  return { at, begin, confirm, send };
}

void test("workflow send refuses invalid person confirmation", async context => {
  const cases: ReadonlyArray<readonly [string, (host: Awaited<ReturnType<typeof hostedConfirmation>>) => string | undefined | Promise<string>]> = [
    ["missing proof", () => undefined],
    ["expired proof", async ({ at, confirm }) => {
      const proof = await confirm();
      at.clock.now += PERSON_CHECK_CHALLENGE_MS;
      return proof;
    }],
    ["missing user verification", ({ confirm }) => confirm(pressFields, SEND_WORKFLOW_CHANGE, false)],
    ["malformed proof", () => "{"],
    ["different action", ({ confirm }) => confirm(pressFields, CHANGE_GITHUB_APP)],
    ["different change ID", ({ at, confirm }) => {
      const other = { ...change, id: "change-2", branch: "agent/other" };
      at.hand(other);
      return confirm({ ...pressFields, id: other.id });
    }],
    ["different version", ({ confirm }) => confirm({ ...pressFields, version: change.version + 1 })],
    ["different digest", ({ confirm }) => confirm({ ...pressFields, digest: "different digest" })],
  ];
  for (const [name, proof] of cases) {
    await context.test(name, async row => {
      const host = await hostedConfirmation(row);
      assert.deepEqual(await host.send(await proof(host)), confirmAgain);
      assert.equal(host.begin.mock.callCount(), 0);
      assert.equal(host.at.records().length, 0);
      assert.deepEqual(host.at.played.calls, []);
    });
  }
});

void test("workflow send shows how to repair a damaged device key file", async context => {
  const { at, begin, confirm, send } = await hostedConfirmation(context);
  const proof = await confirm();
  await writeFile(at.personCheckPath, "{");
  assert.deepEqual(await send(proof), { outcome: "refused", reason: PERSON_CHECK_DAMAGED });
  assert.equal(begin.mock.callCount(), 0);
  assert.equal(at.records().length, 0);
});

void test("workflow send refuses confirmation that expires during the GitHub read", async context => {
  const { at, begin, confirm, send } = await hostedConfirmation(context);
  const proof = await confirm();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  context.after(() => release.resolve());
  at.lookup.wait = () => {
    entered.resolve();
    return release.promise;
  };
  const sending = send(proof);
  await Promise.race([entered.promise, sending.then(() => assert.fail("Send finished before the GitHub read"))]);
  at.clock.now += PERSON_CHECK_CHALLENGE_MS;
  release.resolve();
  assert.deepEqual(await sending, confirmAgain);
  assert.equal(begin.mock.callCount(), 1);
  assert.equal(at.records().length, 0);
  assert.equal(at.played.timers.size, 0);
  assert.equal(at.posted().length, 0);
});

void test("workflow send begins once with a valid person confirmation", async context => {
  const { at, begin, confirm, send } = await hostedConfirmation(context);
  const proof = await confirm();
  assert.equal((await send(proof)).outcome, "github");
  assert.deepEqual(await send(proof), confirmAgain);
  assert.equal(begin.mock.callCount(), 1);
  assert.equal(at.records().length, 1);
  assert.deepEqual(at.played.calls, []);
});

void test("workflow send spends confirmation even when the change has moved", async context => {
  const { at, begin, confirm, send } = await hostedConfirmation(context);
  const replaced = await confirm();
  at.hand({ ...change, version: change.version + 1 });
  assert.deepEqual(await send(replaced), changeMoved);
  at.hand({ ...change, title: "Changed digest" });
  assert.deepEqual(await send(await confirm()), changeMoved);
  at.hand(change);
  assert.deepEqual(await send(replaced), confirmAgain);
  assert.equal(begin.mock.callCount(), 2);
  assert.equal(at.records().length, 0);
  assert.deepEqual(at.played.calls, []);
});

void test("a local approval serves an inert page first and sends only after the signed-in browser posts it", async (context) => {
  const at = await host(context, true);
  const { url } = await at.press();
  assert.ok(url, "A local operator can start an approval");
  const { searchParams } = new URL(url);
  assert.equal(searchParams.get("redirect_uri"), at.base + GITHUB_WORKFLOW_PUSH_CALLBACK_PATH);
  const state = searchParams.get("state");
  const page = await at.call(`${GITHUB_WORKFLOW_PUSH_CALLBACK_PATH}?code=${CODE}&state=${state}`, undefined, {});
  assert.deepEqual([page.status, page.location, page.referrer, page.text],
    [200, null, "strict-origin", "<!doctype html><title>Test web build</title>"]);
  for (const malformed of [{}, { code: "", state }]) {
    const rejected = await at.call(WORKFLOW_CHANGE_RETURN_API_PATH, malformed);
    assert.equal(rejected.status, 400);
  }
  assert.equal(at.exchanges(), 0);
  const accepted = await at.call(WORKFLOW_CHANGE_RETURN_API_PATH, { code: CODE, state });
  assert.deepEqual([accepted.status, JSON.parse(accepted.text)], [200, { changeId: change.id }]);
  await at.presses().settled();
  assert.equal(at.records()[0]?.result?.outcome, "sent");
  assert.equal(at.records()[0]?.result?.handedBack, true);
  assert.equal(at.exchanges(), 1);
  assert.equal(at.posted().length, 1);
  assert.doesNotMatch(at.posted()[0]!.body, / \/workflow-changes(?:\/|$)/u);
  assert.equal(JSON.stringify([at.records(), at.posted(), at.played.said, at.seen]).includes(CODE), false);
});

void test("a failed running write leaves the approval and its timer available for retry", async (context) => {
  const at = await host(context, true);
  const { url } = await at.press();
  assert.ok(url);
  const body = { code: CODE, state: new URL(url).searchParams.get("state") };
  const database = at.changes.database()!;
  database.exec(`CREATE TEMP TRIGGER refuse_running BEFORE UPDATE ON presses
    WHEN json_extract(NEW.record, '$.state') = 'running'
    BEGIN SELECT RAISE(ABORT, 'cannot save running'); END`);
  const refused = await at.call(WORKFLOW_CHANGE_RETURN_API_PATH, body);
  assert.equal(refused.status, 503);
  assert.equal(at.records()[0]?.state, "begun");
  assert.equal(at.exchanges(), 0);
  assert.equal(at.played.timers.size, 1);
  database.exec("DROP TRIGGER refuse_running");
  assert.equal((await at.call(WORKFLOW_CHANGE_RETURN_API_PATH, body)).status, 200);
  await at.presses().settled();
  assert.equal(at.records()[0]?.result?.outcome, "sent");
  assert.equal(at.exchanges(), 1);
  assert.equal(at.played.timers.size, 0);
});

void test("a local return tells a browser without a live sign-in to sign in and start again", async (context) => {
  const at = await host(context, true);
  const { url } = await at.press();
  assert.ok(url);
  const body = { code: CODE, state: new URL(url).searchParams.get("state") };
  for (const headers of [{}, { authorization: `Bearer ${VALID_TOKEN}` }]) {
    const refused = await at.call(WORKFLOW_CHANGE_RETURN_API_PATH, body, headers);
    assert.deepEqual([refused.status, JSON.parse(refused.text)], [403, { error: "Run cairn open to sign in, then start again." }]);
  }
  assert.equal((await at.call(LOCAL_SIGN_IN_END_PATH, {})).status, 200);
  const ended = await at.call(WORKFLOW_CHANGE_RETURN_API_PATH, body);
  assert.deepEqual([ended.status, JSON.parse(ended.text)], [403, { error: "Run cairn open to sign in, then start again." }]);
  assert.equal(at.exchanges(), 0);
});

void test("a local return refuses an approval for a replaced press or another browser", async (context) => {
  const at = await host(context, true);
  const old = await at.press();
  const current = await at.press();
  assert.ok(old.url && current.url);
  const other = await at.localPage();
  const body = (url: string) => ({ code: CODE, state: new URL(url).searchParams.get("state") });
  const replaced = await at.call(WORKFLOW_CHANGE_RETURN_API_PATH, body(old.url));
  const wrongBrowser = await at.call(WORKFLOW_CHANGE_RETURN_API_PATH, body(current.url), { [LOCAL_SIGN_IN_HEADER]: other.signIn });
  for (const refusal of [replaced, wrongBrowser]) {
    assert.deepEqual([refusal.status, JSON.parse(refusal.text)], [409, { error: "This approval doesn't match your current request. Start again." }]);
  }
  assert.equal(at.exchanges(), 0);
  assert.equal((await at.call(WORKFLOW_CHANGE_RETURN_API_PATH, body(current.url))).status, 200);
  await at.presses().settled();
});

void test("a local approval code can be used only once, even with a new press", async (context) => {
  const at = await host(context, true);
  const { url } = await at.press();
  assert.ok(url);
  const body = { code: CODE, state: new URL(url).searchParams.get("state") };
  assert.equal((await at.call(WORKFLOW_CHANGE_RETURN_API_PATH, body)).status, 200);
  await at.presses().settled();
  at.hand(change);
  const next = await at.press();
  assert.ok(next.url);
  for (const state of [body.state, new URL(next.url).searchParams.get("state")]) {
    const replay = await at.call(WORKFLOW_CHANGE_RETURN_API_PATH, { ...body, state });
    assert.deepEqual([replay.status, JSON.parse(replay.text)], [409, { error: "This approval was already used. Start again." }]);
  }
  assert.equal(at.exchanges(), 1);
});

/** Holds GitHub's commit until released. */
function held(played: { commit: () => Promise<void> }) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  played.commit = () => { reached.resolve(); return release.promise; };
  return { reached: reached.promise, release: () => release.resolve() };
}

void test("a press sends the shown change once, after the browser is gone, and nothing secret is kept or shown", async (context) => {
  const at = await host(context);
  const commit = held(at.played);
  const begun = await at.press();
  const url = new URL(begun.url!);
  const alternate = await at.call(WORKFLOW_CHANGE_RETURN_API_PATH, { code: CODE, state: url.searchParams.get("state") });
  assert.equal(alternate.status, 404);
  assert.equal(at.exchanges(), 0);
  const back = await at.comeBack(begun.url!);
  assert.deepEqual([back.status, back.location, back.referrer], [303, "/workflow-changes/change-1", "no-referrer"]);
  await commit.reached;
  commit.release();
  await at.presses().settled();
  assert.equal(url.searchParams.get("code_challenge"), createHash("sha256").update(at.played.verifier).digest("base64url"));
  assert.deepEqual([url.origin + url.pathname, url.searchParams.get("client_id"), url.searchParams.get("login"), url.searchParams.get("redirect_uri")],
    [`${GITHUB_WEB_ORIGIN}/login/oauth/authorize`, "Iv1.client", "operator", `${ALLOWED_ORIGIN}${GITHUB_WORKFLOW_PUSH_CALLBACK_PATH}`]);
  assert.deepEqual(at.records().map(({ state, result, by, accountId }) => ({ state, result, by, accountId })),
    [{ state: "done", result: { outcome: "sent", reason: null, commit: MADE, handedBack: true }, by: OPERATOR, accountId: 4242 }]);
  assert.deepEqual(at.posted().map(({ title, body }) => [title, body]), [["Workflow change sent to GitHub",
    `${OPERATOR} pressed Send to GitHub on Dec 28, 2026, 7:00 AM EST for trig-point/tare, branch agent/ci. ${ALLOWED_ORIGIN}/workflow-changes/change-1`]]);
  const list = JSON.parse((await at.call(WORKFLOW_CHANGES_API_PATH)).text) as object;
  assert.deepEqual(list, { changes: [], sent: [{ id: "change-1", version: 1 }] });
  const shown = JSON.parse((await at.call(WORKFLOW_CHANGE_VIEW_API_PATH, { id: "change-1", version: 1 })).text) as { lastPress: { commit: string } };
  assert.equal(shown.lastPress.commit, MADE);
  const everywhere = JSON.stringify([at.records(), at.posted(), at.played.said, at.seen, begun]);
  for (const secret of [...SECRETS, at.played.verifier]) assert.equal(everywhere.includes(secret), false, secret);
});

void test("only the signed-in operator who began can finish a press, and only once", async (context) => {
  const at = await host(context);
  const local = { authorization: `Bearer ${VALID_TOKEN}` };
  for (const path of [WORKFLOW_CHANGE_PRESS_API_PATH, WORKFLOW_CHANGE_HAND_BACK_API_PATH, WORKFLOW_CHANGE_REMOVED_API_PATH]) {
    assert.equal((await at.call(path, {}, local)).status, 403);
    assert.equal((await at.call(path, {}, { ...await signIn(), origin: UNTRUSTED_ORIGIN })).status, 403);
  }
  const { url } = await at.press();
  await at.comeBack(url!, local);
  await at.comeBack(url!, await signIn(`other-${OPERATOR}`));
  assert.equal(at.exchanges(), 0);
  await at.comeBack(url!);
  await at.presses().settled();
  await at.comeBack(url!);
  await at.presses().settled();
  assert.equal(at.exchanges(), 1);
});

void test("a change that differs from the shown one is not sent, at the press or on the return", async (context) => {
  const at = await host(context);
  assert.equal((await at.press("digest of an older one")).reason, "The change differs from the one shown. Reload the page.");
  const { url } = await at.press();
  at.hand({ ...change, title: "Swapped" });
  await at.comeBack(url!);
  await at.presses().settled();
  assert.deepEqual([at.exchanges(), at.records()[0]?.result?.outcome, at.posted()[0]?.title], [0, "not-sent", "Workflow change not sent"]);
});

void test("while a press runs a second one is refused and Discard does nothing", async (context) => {
  const at = await host(context);
  const commit = held(at.played);
  const first = await at.press();
  const second = await at.press();
  await at.comeBack(first.url!);
  assert.equal(at.exchanges(), 0, "only the newest approval can come back");
  await at.comeBack(second.url!);
  await commit.reached;
  assert.equal((await at.press()).reason, "Another send is running.");
  assert.equal((await at.call(WORKFLOW_CHANGE_DISCARD_API_PATH, { id: "change-1", version: 1 })).status, 409);
  commit.release();
  await at.presses().settled();
});

void test("a press cut off by a restart blocks the next one until the operator clears it, either way", async (context) => {
  for (const way of ["removed", "hand-back"] as const) {
    await context.test(way, async (step) => {
      const at = await host(step);
      const commit = held(at.played);
      await at.comeBack((await at.press()).url!);
      await commit.reached;
      const cut = at.presses().settled();
      at.restart();
      assert.deepEqual([at.records()[0]?.result?.outcome, at.records()[0]?.result?.handedBack], ["unknown", false]);
      assert.equal((await at.press()).reason, "Handing back access isn't proven.");
      // The first process is gone; its answer is let out before the clearing, which writes later.
      commit.release();
      await cut;
      at.records().forEach(record => at.changes.database()!.prepare("UPDATE presses SET record = ? WHERE id = ?")
        .run(JSON.stringify({ ...record, result: { outcome: "unknown", reason: null, commit: null, handedBack: false } }), record.id));
      at.hand(change);
      at.restart();
      const named = { pressId: at.records()[0]!.id };
      if (way === "removed") await at.call(WORKFLOW_CHANGE_REMOVED_API_PATH, named);
      else {
        const { text } = await at.call(WORKFLOW_CHANGE_HAND_BACK_API_PATH, named);
        at.played.calls.length = 0;
        await at.comeBack((JSON.parse(text) as { url: string }).url);
        await at.presses().settled();
        assert.deepEqual(at.played.calls, ["POST /login/oauth/access_token", "GET /user", "DELETE /applications/Iv1.client/grant"]);
      }
      assert.equal((await at.press()).outcome, "github");
    });
  }
});

void test("an alert is posted once, survives a restart and is withdrawn when the access is cleared", async (context) => {
  const at = await host(context);
  const { url } = await at.press();
  const ok = at.dependencies.fetch;
  at.dependencies.fetch = (input, init) => init?.method === "DELETE" ? Promise.resolve(json({}, 422)) : ok(input, init);
  await at.comeBack(url!);
  await at.presses().settled();
  at.restart();
  assert.deepEqual(at.posted().map(({ title, status }) => [title, status]), [["Check GitHub: access may still be open", "open"]]);
  assert.match(at.posted()[0]!.body, /The change was sent\. Access may still be open\. https:[^ ]*\/workflow-changes$/u);
  await at.call(WORKFLOW_CHANGE_REMOVED_API_PATH, { pressId: at.records()[0]!.id });
  assert.deepEqual(at.posted().map(({ status }) => status), ["withdrawn"]);
  assert.deepEqual(at.presses().lastPress("change-1"), { outcome: "sent", reason: null, commit: MADE, handedBack: false, cleared: true });
});

void test("the press's time limit stops its calls to GitHub and leaves handing back its own", async (context) => {
  const at = await host(context);
  at.played.commit = () => { at.played.press.abort(); return Promise.resolve(); };
  await at.comeBack((await at.press()).url!);
  await at.presses().settled();
  assert.deepEqual([at.records()[0]?.result?.outcome, at.records()[0]?.result?.handedBack], ["unknown", true]);
});

void test("no agent and no local token can close the operator's ask about a press", async (context) => {
  const at = await host(context);
  const id = "00000000-0000-4000-8000-000000000001";
  assert.equal(at.asks.postPressAsk({ id, machine: "host", title: "Workflow change not sent", body: "Body" }), undefined);
  const ask = async (operation: AskOperation, caller: Partial<RouterHandlerContext>) => {
    const reply = Promise.withResolvers<{ type: string; code?: string }>();
    await at.asks.handle({ type: "operator.ask.request", requestId: id, operation }, {
      ownerId: "owner", nodeIdDefault: "host", version: PROTOCOL_VERSION_MAX, peerCapabilities: [], terminate: () => assert.fail("terminated"),
      send: message => { reply.resolve(message); }, sendWithCompletion: message => Promise.resolve(reply.resolve(message)), ...caller,
    });
    return reply.promise;
  };
  const lane = { laneNodeId: "host", laneAskOwner: "a".repeat(64), laneCredentialCurrent: () => true, revoked: new AbortController().signal };
  const [{ updatedAt }] = at.posted() as unknown as [{ updatedAt: string }];
  const close = { action: "answer", id, updatedAt, answer: "Seen" } as const;
  const refused: [AskOperation, Partial<RouterHandlerContext>][] = [
    [{ action: "withdraw", id }, lane], [{ action: "update", id, body: "Nothing happened" }, lane], [close, lane], [close, {}],
  ];
  for (const [operation, caller] of refused) assert.equal((await ask(operation, caller)).type, "error", operation.action);
  assert.deepEqual(at.posted().map(({ status, body }) => [status, body]), [["open", "Body"]]);
  const operatorAccess = { email: OPERATOR, expiresAt: Date.now() + 60_000, assertion: "signed" };
  assert.equal((await ask(close, { operatorAccess })).type, "operator.ask.result");
});

/** A press whose commit went out and whose access GitHub would not delete. */
async function leftOpen(at: Awaited<ReturnType<typeof host>>) {
  at.played.answer.set(...REFUSE_DELETION);
  at.hand(change);
  await at.comeBack((await at.press()).url!);
  await at.presses().settled();
  at.played.answer.clear();
  return at.records().at(-1)!;
}

const listedAccess = async (at: Awaited<ReturnType<typeof host>>) =>
  (JSON.parse((await at.call(WORKFLOW_CHANGES_API_PATH)).text) as { unproven?: { pressId: string; problem?: string } }).unproven;

const handBack = async (at: Awaited<ReturnType<typeof host>>, pressId: string) =>
  JSON.parse((await at.call(WORKFLOW_CHANGE_HAND_BACK_API_PATH, { pressId })).text) as { url?: string; reason?: string };

void test("an old page clears nothing it never showed, and a discarded change keeps the way out", async (context) => {
  const at = await host(context);
  const left = await leftOpen(at);
  const stale = await at.call(WORKFLOW_CHANGE_REMOVED_API_PATH, { pressId: "an older one" });
  assert.deepEqual([JSON.parse(stale.text), (await handBack(at, "an older one")).reason],
    [{ outcome: "refused", reason: "Reload the page." }, "Reload the page."]);
  assert.equal((await listedAccess(at))?.pressId, left.id);
});

void test("a hand-back clears only the same app's access for the same account", async (context) => {
  const at = await host(context);
  const first = await leftOpen(at);
  at.changes.database()!.prepare("INSERT INTO presses VALUES (?, ?)").run("other-app", JSON.stringify({ ...first, id: "other-app", clientId: "Iv1.other" }));
  at.changes.database()!.prepare("INSERT INTO presses VALUES (?, ?)").run("other-user", JSON.stringify({ ...first, id: "other-user", accountId: 7 }));
  await at.comeBack((await handBack(at, first.id)).url!);
  await at.presses().settled();
  assert.deepEqual(at.records().filter(({ clearedAt }) => clearedAt !== undefined).map(({ id }) => id), [first.id]);
  assert.equal((await handBack(at, "other-app")).reason, "Remove the access at GitHub, then press I removed it.");
});

void test("access another account gave is cleared only by the operator's word", async (context) => {
  const at = await host(context);
  at.played.answer.set("GET /user", () => json({ id: 7, login: "someone" }));
  const foreign = await leftOpen(at);
  assert.equal(foreign.result?.otherAccount, true);
  assert.equal((await handBack(at, foreign.id)).reason, "Remove the access at GitHub, then press I removed it.");
  assert.equal((await listedAccess(at))?.pressId, foreign.id);
});

void test("a hand-back that failed proves nothing and says why", async (context) => {
  for (const broken of [false, true]) {
    await context.test(broken ? "it broke before GitHub" : "GitHub refused the code", async (step) => {
      const at = await host(step);
      const left = await leftOpen(at);
      const { url } = await handBack(at, left.id);
      at.played.broken = broken;
      at.played.answer.set("POST /login/oauth/access_token", () => json({ error: "bad_verification_code" }));
      await at.comeBack(url!);
      await at.presses().settled();
      assert.equal(at.records().at(-1)!.result?.handedBack, false);
      assert.deepEqual(await listedAccess(at), {
        pressId: left.id, settingsUrl: `${GITHUB_WEB_ORIGIN}/settings/apps/authorizations`,
        problem: broken ? "GitHub could not be read." : "GitHub gave no access.",
      });
    });
  }
});

void test("an approval that is too late or replaced ends its press and leaves nothing waiting", async (context) => {
  const at = await host(context);
  await at.press();
  const { url } = await at.press();
  assert.equal(at.played.timers.size, 1);
  for (const expire of [...at.played.timers]) expire();
  assert.equal(at.played.timers.size, 0);
  assert.equal((await at.comeBack(url!)).location, "/workflow-changes/change-1");
  assert.deepEqual(at.records().map(({ state, result }) => [state, result?.reason]),
    [["done", "A newer press replaced it."], ["done", "The approval came back too late."]]);
  assert.deepEqual(at.posted().map(({ title }) => title), ["Workflow change not sent"]);
  assert.equal(at.exchanges(), 0);
});

void test("the operator's account is read by the saved token, and each refusal says which way it failed", async () => {
  const said: string[] = [];
  const read = (key: boolean, respond: () => Promise<Response>) => readOperator("trig-point", {
    githubAccess: { readToken: () => Promise.resolve(key ? { kind: "available", token: TOKEN } : { kind: "missing", browserOrigin: undefined }) },
    diagnostics: message => { said.push(String(message)); },
    dependencies: { fetch: () => respond(), now: Date.now, deadline: () => new AbortController().signal, diagnostics: () => {} },
  } as Parameters<typeof composeWorkflowChanges>[0]);
  const user = () => Promise.resolve(json({ id: 4242, login: "operator" }));
  assert.deepEqual(await read(true, user), { id: 4242, login: "operator" });
  assert.equal(await read(false, user), "Add a GitHub token for trig-point in Settings first");
  assert.equal(await read(true, () => Promise.resolve(json({}, 401))), "The GitHub token for trig-point no longer works. Replace it in Settings");
  assert.equal(await read(true, () => Promise.reject(new TypeError(`fetch failed ${TOKEN}`))), "GitHub did not answer. Try again");
  const unreadable = await readOperator("trig-point", {
    githubAccess: { readToken: () => Promise.reject(new Error(TOKEN)) }, diagnostics: message => { said.push(String(message)); },
  } as Parameters<typeof composeWorkflowChanges>[0]);
  assert.equal(unreadable, "The saved GitHub tokens can't be read");
  assert.equal(said.join().includes(TOKEN), false);
});
