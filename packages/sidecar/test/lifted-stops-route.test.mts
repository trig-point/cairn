import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { before, type TestContext } from "node:test";
import {
  LIFTED_STOPS_API_PATH, LIFT_PULL_REQUEST_API_PATH, LIFT_STOP_API_PATH, LIFT_TICKET_API_PATH, START_STOPS_SWITCH_API_PATH, TAKE_BACK_LIFT_API_PATH,
  liftedStopsSchema, mergeReasonsLeft, pullRequestStopsSchema, startStopsSwitchSchema, stopSubjectKey, ticketStopsSchema,
  type MergeReason, type StartReason,
} from "@cairn/contract/lifted-stops";
import { personDigest } from "../src/person-check-store.ts";
import { LIFT_STOP, PERSON_CHECK_FILE_NAME, PERSON_CHECK_PATH, PERSON_CHECK_PROOF_HEADER, PERSON_CHECK_UNCHANGED, SWITCH_START_STOPS, TAKE_BACK_LIFT } from "@cairn/contract";
import { openPersonChecks } from "../src/person-check.ts";
import { personCheckContentDigest, servePersonCheck } from "../src/person-check-http.ts";
import { softwareKey } from "./support/person-check-key.mts";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { LiftedStopStore } from "../src/lifted-stops.ts";
import { stopText } from "../src/tracked-work-judge-start.ts";
import { createLiftedStopsRoute, liftedStopsDisposition, mayReadLiftedStops, WaitingPullRequests } from "../src/lifted-stops-route.ts";
import type { FreshPullReading } from "../src/tracked-work-read-pull.ts";
import type { StartReasons } from "../src/tracked-work-judge-start.ts";
import { ACCESS_AUDIENCE_TAG, ACCESS_TEAM_DOMAIN, ALLOWED_ORIGIN, closeTestSidecar, sidecarConfig, startHandshakeTestSidecar, UNTRUSTED_ORIGIN, VALID_TOKEN } from "./helpers.mts";

const OPERATOR = "operator@cairn.invalid";
const LOCAL_CHALLENGE_PATH = `${PERSON_CHECK_PATH}?local-test`;
const blocker = (issueId: string): StartReason => ({ kind: "blocker", connectionId: "work", issueId: `uuid-${issueId}`, ticket: issueId, holds: true });
const [A, B] = [blocker("CAI-8"), blocker("CAI-9")];

let keySet: JWTVerifyGetKey;
let signIn: (expiresInSeconds?: number) => Promise<string>;
before(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  keySet = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: "test", alg: "RS256", use: "sig" }] });
  signIn = (expiresInSeconds = 3_600) => {
    const seconds = Math.floor(Date.now() / 1_000);
    return new SignJWT({ type: "app", email: OPERATOR }).setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuer(`https://${ACCESS_TEAM_DOMAIN}`)
      .setAudience(ACCESS_AUDIENCE_TAG).setIssuedAt(seconds - 7_200).setExpirationTime(seconds + expiresInSeconds).sign(privateKey);
  };
});

type PullWorld = {
  repository?: string; state?: string; commit: string; branch: string; reasons: MergeReason[];
  notRead?: string; whileReading?: () => Promise<void> | void;
};
type World = {
  reasons: Record<string, StartReason[]>; unread?: "plan"; holding?: StartReason[]; judgmentUnread?: boolean; workBegan?: boolean;
  whileReading?: () => Promise<void> | void; blockFile?: true; noLinear?: true; pulls?: Record<string, PullWorld>;
  personKey?: true;
  local?: { expiresAt: number; revoked: boolean };
  advisories?: string[];
  beforePerson?: () => void;
  holdReanswer?: Promise<void>; reanswerOutcome?: FreshPullReading; now?: () => number;
};

async function host(context: TestContext, world: World) {
  const root = await mkdtemp(join(tmpdir(), "cairn-lifted-stops-"));
  const filePath = join(root, "lifts.sqlite");
  if (world.blockFile) await mkdir(filePath);
  const diagnostics: string[] = [];
  const timers: (() => void)[] = [];
  const clock = () => (world.now ?? Date.now)();
  const store = new LiftedStopStore(filePath, clock, {
    onDiagnostic: (message) => diagnostics.push(message), schedule: (callback) => { timers.push(callback); return () => undefined; },
  });
  const waitingPulls = new WaitingPullRequests(clock);
  const reanswers: string[] = [];
  const reanswerDone: Promise<void>[] = [];
  const read = async (ticket: string, _signal: AbortSignal, view?: "stops" | "lift"): Promise<StartReasons> => {
    const reasons = world.reasons[ticket] ?? [];
    await world.whileReading?.();
    return { issue: { connectionId: "work", issueId: `uuid-${ticket}` }, keys: [ticket], factsAt: 0, reasons, unread: world.unread === undefined ? [] : [{ kind: world.unread }],
      ...(view === "stops" && world.advisories !== undefined ? { advisories: world.advisories } : {}) };
  };
  const readPull = async (repository: string, number: number): Promise<FreshPullReading> => {
    const key = `${repository.toLowerCase()}#${number}`;
    const pull = world.pulls?.[key];
    if (pull === undefined) return { kind: "not-read", reason: "not-found" };
    await pull.whileReading?.();
    if (pull.notRead !== undefined) return { kind: "not-read", reason: pull.notRead };
    const canonical = (pull.repository ?? repository).toLowerCase();
    const subject = { kind: "merge" as const, repository: canonical, number, targetBranch: pull.branch, commit: pull.commit.toLowerCase() };
    const { left } = mergeReasonsLeft(pull.reasons, store.list(subject));
    const at = "2026-12-29T20:00:00.000Z";
    const reading: FreshPullReading = {
      kind: "reading", repository: canonical, ...(pull.state === undefined ? {} : { state: pull.state }),
      commit: pull.commit, branch: pull.branch, headReadAt: at, verifiedAt: at,
      required: { kind: "read", value: [], readAt: at },
      checks: { kind: "read", value: { answer: "nothing-required" }, readAt: at },
      review: { kind: "read", value: { kind: "none-for-this-commit", olderCommit: null }, readAt: at },
      ticket: { kind: "not-read", reason: "Linear lookup omitted" },
      mayMerge: {
        answer: left.length === 0 ? "may-merge" : "waits", reasons: left, ruleVersion: 5, factsAt: at, watchingOnly: true,
        scope: { riskLevel: { state: "unavailable" }, panelTier: { state: "unavailable" }, roundsRun: { state: "unavailable" },
          reviewServiceVersion: { state: "unavailable" }, tools: [], excludedChecks: [], excludedPaths: [], assumptions: [], notProven: [] }, packets: [],
        note: "Watching only.", declaredWrong: [], declinedHolds: [],
      },
      rawReasons: pull.reasons,
    };
    waitingPulls.record(repository, number, reading);
    return reading;
  };
  const startsStub = { waitingTickets: () => ({ state: "read" as const, rows: world.holding === undefined ? [] : [{ ticket: "CAI-1", outcome: "started" as const, holding: world.holding, unread: world.judgmentUnread === true, refused: false, workBegan: world.workBegan === true }] }), liftsStarted: () => new Map<string, true | null>() };
  const config = sidecarConfig({ access: true, authToken: VALID_TOKEN });
  const route = createLiftedStopsRoute({
    origin: ALLOWED_ORIGIN, store, reasons: () => (world.noLinear ? undefined : read), starts: startsStub, now: clock,
    readPull: () => readPull, waitingPulls,
    onMergeLiftChanged: (subject) => {
      const work = (async () => {
        reanswers.push(`${subject.repository}#${subject.number}:${subject.targetBranch}:${subject.commit}`);
        if (world.holdReanswer !== undefined) await world.holdReanswer;
        if (world.reanswerOutcome !== undefined) return world.reanswerOutcome;
        return await readPull(subject.repository, subject.number);
      })();
      reanswerDone.push(work.then(() => undefined));
      return work;
    },
    onDiagnostic: (message) => diagnostics.push(message),
  });
  const disposition = liftedStopsDisposition({ store, starts: startsStub, waitingPullRequests: () => waitingPulls.list(), mayRead: () => true, onError: (error) => diagnostics.push(String(error)) });
  const personCheckPath = join(root, PERSON_CHECK_FILE_NAME);
  let localOrigin = "";
  const localKey = softwareKey("http://localhost");
  const localChecks = openPersonChecks(personCheckPath);
  if (world.local) await writeFile(personCheckPath, JSON.stringify({ version: 1, everActive: true, keys: [localKey.key], events: [] }));
  if (world.personKey) {
    const rpId = new URL(ALLOWED_ORIGIN).hostname;
    const empty = { version: 1, everActive: false, keys: [], events: [] };
    await writeFile(personCheckPath, JSON.stringify({ ...empty, web: { [personDigest(rpId)]: {
      ...empty, everActive: true, keys: [{ id: "id", rpId, publicKey: "key", counter: 0 }],
    } } }));
  }
  const sidecar = await startHandshakeTestSidecar(
    { ...config, access: { ...config.access!, operatorEmail: OPERATOR } },
    { accessKeySet: keySet, ...(world.personKey ? { personWebOrigin: ALLOWED_ORIGIN,
      localSignIns: { path: join(root, "sign-ins.json"), personCheckPath } } : {}), liftedStops: (request, response, verifier) => {
      const local = world.local;
      if (local !== undefined) {
        const localVerifier = { localSignIn: true as const, localPersonCheck: true, personChecks: localChecks, ownOrigin: () => localOrigin,
          verify: () => Promise.resolve({ kind: "identity" as const, email: OPERATOR, operatorAccess: {
            email: OPERATOR, localOwnerId: "local-owner", get expiresAt() { return local.revoked ? 0 : local.expiresAt; },
          } }) };
        if (request.url === LOCAL_CHALLENGE_PATH) request.url = PERSON_CHECK_PATH;
        return servePersonCheck(request, response, localVerifier, true, assert.fail) || route(request, response, localVerifier);
      }
      let verified = false;
      return route(request, response, { ...verifier, ...(request.headers["x-local-sign-in-host"] === undefined ? {} : { localSignIn: true as const }),
        verify: headers => {
          if (verified && request.method === "POST") world.beforePerson?.();
          verified = true;
          return verifier!.verify(headers);
        } });
    } },
  );
  context.after(async () => { await closeTestSidecar(sidecar); store.close(); await rm(root, { recursive: true, force: true }); });
  const base = `http://${sidecar.address.host}:${String(sidecar.address.port)}`;
  localOrigin = `http://localhost:${String(sidecar.address.port)}`;
  const send = async (path: string, body?: object, headers?: Record<string, string>) => {
    const sent = headers ?? { "cf-access-jwt-assertion": await signIn() };
    const response = await fetch(base + path, body === undefined ? { headers: sent }
      : { method: "POST", headers: { origin: world.local ? localOrigin : ALLOWED_ORIGIN, "content-type": "application/json", ...sent }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as unknown };
  };
  const look = async (ticket: string) => ticketStopsSchema.parse((await send(`${LIFT_TICKET_API_PATH}?key=${ticket}`)).body);
  const lookPull = async (repository: string, number: number) => pullRequestStopsSchema.parse(
    (await send(`${LIFT_PULL_REQUEST_API_PATH}?repository=${encodeURIComponent(repository)}&number=${number}`)).body,
  );
  const lift = async (ticket: string, why = "the blocker is wrong", headers?: Record<string, string>) => {
    const { subject, digest } = await look(ticket);
    return send(LIFT_STOP_API_PATH, { ticket, subject, digest, why }, headers);
  };
  const readViaMcp = async () => {
    const replies: unknown[] = [];
    if (disposition.kind === "handler") await disposition.handle({ type: "tracked-work.lifted-stops.get", requestId: "req-1", paneId: "pane-1" }, { send: (message) => replies.push(message) } as Parameters<typeof disposition.handle>[1]);
    return liftedStopsSchema.parse(JSON.parse((replies[0] as { result: { kind: "list"; json: string } }).result.json));
  };
  const list = async () => liftedStopsSchema.parse((await send(LIFTED_STOPS_API_PATH)).body).lifts;
  const waitingLines = async () => liftedStopsSchema.parse((await send(LIFTED_STOPS_API_PATH)).body).waiting;
  const waitingPullLines = async () => liftedStopsSchema.parse((await send(LIFTED_STOPS_API_PATH)).body).waitingPullRequests;
  const waiting = async () => (await waitingLines()).map(({ liftedSince }) => liftedSince);
  const proof = async (action: string, fields: object) => {
    const answer = await send(LOCAL_CHALLENGE_PATH, { action, content: personCheckContentDigest(fields) }, {});
    assert.equal(answer.status, 200);
    const { outcome, id, options } = answer.body as { outcome: string; id: string; options: { challenge: string } };
    assert.equal(outcome, "challenge", JSON.stringify(answer.body));
    return { [PERSON_CHECK_PROOF_HEADER]: JSON.stringify({ id, response: localKey.assertion(options.challenge, localOrigin) }) };
  };
  return { filePath, store, diagnostics, timers, reanswers, reanswerDone, waitingPulls, send, look, lookPull, lift, list, waiting, waitingLines, waitingPullLines, readViaMcp, proof };
}

void test("local Stops writes require the right proof and a live sign-in", async context => {
  const local = { expiresAt: Date.now() + 60_000, revoked: false };
  const world: World = { reasons: { "CAI-1": [A] }, local };
  const machine = await host(context, world);
  const { subject, digest } = await machine.look("CAI-1");
  const lift = { ticket: "CAI-1", subject, digest, why: "test" };
  assert.equal((await machine.send(LIFT_STOP_API_PATH, lift, {})).status, 403);
  const stale = await machine.proof(LIFT_STOP, lift);
  world.reasons["CAI-1"] = [B];
  assert.equal((await machine.send(LIFT_STOP_API_PATH, lift, stale)).status, 409);
  world.reasons["CAI-1"] = [A];
  for (const end of [() => { local.revoked = true; }, () => { local.expiresAt = 0; }]) {
    const proof = await machine.proof(LIFT_STOP, lift);
    world.whileReading = end;
    assert.equal((await machine.send(LIFT_STOP_API_PATH, lift, proof)).status, 403);
    delete world.whileReading;
    local.revoked = false;
    local.expiresAt = Date.now() + 60_000;
  }
  assert.deepEqual(await machine.list(), []);
  for (const headers of [{ origin: UNTRUSTED_ORIGIN }, { authorization: `Bearer ${VALID_TOKEN}` }]) {
    assert.equal((await machine.send(LIFT_STOP_API_PATH, lift, { ...await machine.proof(LIFT_STOP, lift), ...headers })).status, 403);
  }
  assert.equal((await machine.send(LIFT_STOP_API_PATH, lift, await machine.proof(LIFT_STOP, lift))).status, 200);
  const [stored] = await machine.list();
  const takeBack = { id: stored!.id };
  assert.equal((await machine.send(TAKE_BACK_LIFT_API_PATH, takeBack, await machine.proof(LIFT_STOP, takeBack))).status, 403);
  assert.equal((await machine.send(TAKE_BACK_LIFT_API_PATH, takeBack, await machine.proof(TAKE_BACK_LIFT, takeBack))).status, 200);
  const toggle = { enabled: true };
  assert.equal((await machine.send(START_STOPS_SWITCH_API_PATH, toggle, {})).status, 403);
  assert.equal((await machine.send(START_STOPS_SWITCH_API_PATH, toggle, await machine.proof(SWITCH_START_STOPS, toggle))).status, 200);
});

void test("Stops shows cached advice and rejects a digest from earlier decision evidence", async context => {
  const reason = { kind: "design-decision", decisionId: "decision", line: "Use the direct endpoint", evidenceHash: "old", holds: true } as const;
  const world: World = { reasons: { "CAI-1": [reason] }, advisories: ["Design decisions not read"] };
  const machine = await host(context, world);
  const miss = await machine.look("CAI-2");
  assert.deepEqual([miss.holds, miss.advisories], [[], ["Design decisions not read"]]);
  world.advisories = ["first: Models disagree", "second: Conflict unclear", "third: Decision receipt unconfirmed"];
  const shown = await machine.look("CAI-1");
  assert.deepEqual(shown.advisories, world.advisories);
  assert.equal(shown.holds.length, 1);
  const fields = { ticket: "CAI-1", subject: shown.subject, digest: shown.digest, why: "test" };
  assert.equal((await machine.send(LIFT_STOP_API_PATH, fields)).status, 200);
  world.reasons["CAI-1"] = [{ ...reason, evidenceHash: "new" }];
  assert.equal((await machine.send(LIFT_STOP_API_PATH, fields)).status, 409);
  assert.equal((await machine.look("CAI-1")).holds.length, 1);
});

void test("merge decision lifts retain separate evidence and reject a stale repeat", async context => {
  const first = { kind: "design-decision", decisionId: "first", line: "Pull request line", evidenceHash: "first-proof",
    decisionWords: "Use the relay", decisionDate: "2026-12-29", missing: "Against decision", owner: "pull-request-agent" } as const;
  const second = { ...first, decisionId: "second" };
  const unread = { kind: "design-decision-not-read", missing: "Unread decisions", cause: "Unread decisions", owner: "orchestrator" } as const;
  const pull: PullWorld = { commit: "a".repeat(40), branch: "main", reasons: [first, second, unread] };
  const machine = await host(context, { reasons: {}, pulls: { "trig-point/cairn#7": pull } });
  const shown = await machine.lookPull("trig-point/cairn", 7);
  assert.equal(shown.holds.length, 2);
  assert.ok(shown.holds.every(({ liftable }) => liftable));
  assert.deepEqual(shown.unread, [unread.cause]);
  const lift = { subject: shown.subject, digest: shown.digest, why: "verified" };
  const posted = await machine.send(LIFT_STOP_API_PATH, lift);
  assert.equal(posted.status, 200);
  assert.deepEqual((await machine.send(LIFT_STOP_API_PATH, lift)).body, posted.body);
  assert.deepEqual((await machine.lookPull("trig-point/cairn", 7)).unread, [unread.cause]);
  pull.reasons = [{ ...first, evidenceHash: "new-proof" }, second, unread];
  assert.equal((await machine.send(LIFT_STOP_API_PATH, lift)).status, 409);
});

void test("a lane's credential, the host's token, an ended session and another page are refused for both writes", async (context) => {
  const machine = await host(context, { reasons: { "CAI-1": [A] } });
  assert.equal((await machine.lift("CAI-1")).status, 200);
  const id = (await machine.list())[0]!.id;
  const operator = await signIn();
  const rows: readonly (readonly [string, Record<string, string>])[] = [
    ["a lane's credential", { authorization: "Bearer lane-" + "credential", "cf-access-jwt-assertion": operator }],
    ["the host's own token", { authorization: `Bearer ${VALID_TOKEN}` }],
    ["the host's own token beside a sign-in", { authorization: `Bearer ${VALID_TOKEN}`, "cf-access-jwt-assertion": operator }],
    ["an ended session", { "cf-access-jwt-assertion": await signIn(-60) }],
    ["another page", { origin: UNTRUSTED_ORIGIN, "cf-access-jwt-assertion": operator }],
    ["a computer without a web address", { "x-local-sign-in-host": "1", "cf-access-jwt-assertion": operator }],
  ];
  const { subject, digest } = await machine.look("CAI-1");
  for (const [name, headers] of rows) {
    assert.equal((await machine.send(LIFT_STOP_API_PATH, { ticket: "CAI-1", subject, digest, why: "x" }, headers)).status, 403, `${name}: lift`);
    assert.equal((await machine.send(TAKE_BACK_LIFT_API_PATH, { id }, headers)).status, 403, `${name}: take back`);
  }
  assert.deepEqual((await machine.list()).map(({ takenBack }) => takenBack), [undefined]);
});

void test("a session that ends while the ticket is read lifts nothing", async (context) => {
  const world: World = { reasons: { "CAI-1": [A] } };
  const machine = await host(context, world);
  const { subject, digest } = await machine.look("CAI-1");
  world.whileReading = () => { context.mock.method(Date, "now", () => 8_000_000_000_000); };
  const answer = await machine.send(LIFT_STOP_API_PATH, { ticket: "CAI-1", subject, digest, why: "x" });
  context.mock.restoreAll();
  assert.equal(answer.status, 403);
  assert.deepEqual(machine.store.list(), []);
});

void test("an empty reason and another ticket's digest with the same blocker lift nothing", async (context) => {
  const machine = await host(context, { reasons: { "CAI-1": [A], "CAI-2": [A] } });
  assert.equal((await machine.lift("CAI-1", "   ")).status, 400);
  const [first, other] = [await machine.look("CAI-1"), await machine.look("CAI-2")];
  assert.equal((await machine.send(LIFT_STOP_API_PATH, { ticket: "CAI-1", subject: first.subject, digest: other.digest, why: "x" })).status, 409);
  assert.deepEqual(machine.store.list(), []);
});

void test("two clicks at once give one lift, and a later click answers it", async (context) => {
  const world: World = { reasons: { "CAI-1": [A] } };
  const machine = await host(context, world);
  const { subject, digest } = await machine.look("CAI-1");
  const both = Promise.withResolvers<void>();
  let reading = 0;
  world.whileReading = () => { if (++reading === 2) both.resolve(); return both.promise; };
  const click = () => machine.send(LIFT_STOP_API_PATH, { ticket: "CAI-1", subject, digest, why: "x" });
  const answers = await Promise.all([click(), click()]);
  delete world.whileReading;
  const later = await click();
  assert.deepEqual([...answers, later].map(({ status }) => status), [200, 200, 200]);
  assert.equal(new Set([...answers, later].map(({ body }) => (body as { lift: { id: string } }).lift.id)).size, 1);
  assert.equal(machine.store.list().length, 1);
});

void test("A lifted, then B, then A taken back: A holds again and B doesn't, and the list shows both", async (context) => {
  const world: World = { reasons: { "CAI-1": [A] } };
  const machine = await host(context, world);
  await machine.lift("CAI-1", "first");
  world.reasons["CAI-1"] = [A, B];
  assert.deepEqual((await machine.look("CAI-1")).holds.map(({ text }) => text), ["Blocked by CAI-9"]);
  await machine.lift("CAI-1", "second");
  const [second, first] = await machine.list();
  assert.deepEqual([second!.reasons.length, first!.reasons.length], [1, 1], "a row holds only what still held");
  const taken = await machine.send(TAKE_BACK_LIFT_API_PATH, { id: first!.id });
  assert.deepEqual(await machine.send(TAKE_BACK_LIFT_API_PATH, { id: first!.id }), taken);
  assert.deepEqual((await machine.look("CAI-1")).holds.map(({ text }) => text), ["Blocked by CAI-8"]);
  assert.deepEqual((await machine.list()).map(({ why, by, takenBack }) => [why, by, takenBack?.by]), [["second", OPERATOR, undefined], ["first", OPERATOR, OPERATOR]]);
});

void test("an unread source is named, only what was read is lifted, and nothing read is never nothing to lift", async (context) => {
  const world: World = { reasons: { "CAI-1": [A] }, unread: "plan" };
  const machine = await host(context, world);
  assert.deepEqual((await machine.look("CAI-1")).unread, ["The plan could not be read"]);
  assert.equal((await machine.lift("CAI-1")).status, 200);
  assert.deepEqual(machine.store.list()[0]!.reasons.map(({ text }) => text), ["Blocked by CAI-8"]);
  const none = await machine.lift("CAI-2");
  assert.equal(none.status, 409);
  assert.deepEqual((none.body as { view: { unread: string[] } }).view.unread, ["The plan could not be read"]);
});

void test("only the director and an orchestrator, from their own pane, read the lifts", () => {
  const agent = (paneId: string, role: "orchestrator" | "lane") => ({ nodeId: "node", message: { paneId, role } });
  const ports = {
    feed: { getRoster: () => [agent("o", "orchestrator"), agent("l", "lane"), agent("d", "lane")] },
    identities: { resolvePaneIdentity: (_node: string, paneId: string) => ({ ref: { node: "node", kind: "session", value: paneId }, matches: ({ value }: { value: string }) => value === paneId }) },
    asks: { readDirectorDesignation: () => ({ ref: { node: "node", kind: "session", value: "d" }, label: "director" }) },
  } as unknown as Parameters<typeof mayReadLiftedStops>[2];
  const caller = { laneNodeId: "node", laneAskOwner: "a", revoked: new AbortController().signal, laneCredentialCurrent: () => true } as unknown as Parameters<typeof mayReadLiftedStops>[0];
  assert.deepEqual(["o", "d", "l"].map((pane) => mayReadLiftedStops(caller, pane, ports)), [true, true, false]);
  assert.equal(mayReadLiftedStops({ ...caller, laneNodeId: undefined }, "d", ports), false, "a browser or the host's token is no agent");
});

void test("a waiting line says when the lifts in force cover every reason of its start", async (context) => {
  const world: World = { reasons: { "CAI-1": [A] }, holding: [A] };
  const machine = await host(context, world);
  assert.deepEqual(await machine.waiting(), [false]);
  await machine.lift("CAI-1");
  assert.deepEqual(await machine.waiting(), [true]);
  world.holding = [A, B];
  assert.deepEqual(await machine.waiting(), [false], "one of its two reasons is not lifted");
  world.holding = [A];
  await machine.send(TAKE_BACK_LIFT_API_PATH, { id: (await machine.list())[0]!.id });
  assert.deepEqual(await machine.waiting(), [false]);
});

void test("a click after the shown reason went away lifts nothing, though an older lift covers another", async (context) => {
  const world: World = { reasons: { "CAI-1": [A] } };
  const machine = await host(context, world);
  await machine.lift("CAI-1");
  world.reasons["CAI-1"] = [A, B];
  const { subject, digest } = await machine.look("CAI-1");
  world.reasons["CAI-1"] = [A];
  assert.equal((await machine.send(LIFT_STOP_API_PATH, { ticket: "CAI-1", subject, digest, why: "x" })).status, 409);
  assert.equal(machine.store.list().length, 1);
});

void test("A lifted, a start waits for B, B lifted, A taken back: the line doesn't say lifted", async (context) => {
  const world: World = { reasons: { "CAI-1": [A] } };
  const machine = await host(context, world);
  await machine.lift("CAI-1");
  world.reasons["CAI-1"] = [A, B];
  world.holding = [A, B];
  await machine.lift("CAI-1");
  await machine.send(TAKE_BACK_LIFT_API_PATH, { id: (await machine.list())[1]!.id });
  assert.deepEqual((await machine.waitingLines()).map(({ liftedSince, reasons }) => ({ liftedSince, reasons })),
    [{ liftedSince: false, reasons: [stopText(A)] }]);
});

void test("a waiting start with an unread source is never shown as lifted", async (context) => {
  const machine = await host(context, { reasons: { "CAI-1": [A] }, holding: [A], judgmentUnread: true });
  assert.equal((await machine.lift("CAI-1")).status, 200);
  assert.deepEqual(await machine.waiting(), [false]);
});

void test("the start switch retries an unreadable file, updates on operator change, rejects agent sessions, and shows when lifts fail", async (context) => {
  const { filePath, store, diagnostics, timers, send, readViaMcp } = await host(context, { reasons: {}, blockFile: true });
  assert.deepEqual([store.startStops().state, diagnostics.length], ["not-read", 1]);
  const unreadHttp = liftedStopsSchema.parse((await send(LIFTED_STOPS_API_PATH)).body);
  assert.deepEqual([unreadHttp.startStops.state, unreadHttp.liftsState, (await readViaMcp()).startStops.state], ["not-read", "not-read", "not-read"]);

  await rm(filePath, { recursive: true });
  timers.pop()!();
  assert.deepEqual(store.startStops(), { state: "off", by: null, at: null });

  const operator = await signIn();
  for (const [label, headers] of [
    ["lane credential", { authorization: "Bearer lane-token", "cf-access-jwt-assertion": operator }],
    ["host token", { authorization: `Bearer ${VALID_TOKEN}` }],
    ["expired session", { "cf-access-jwt-assertion": await signIn(-60) }],
    ["wrong origin", { origin: UNTRUSTED_ORIGIN, "cf-access-jwt-assertion": operator }],
    ["local sign-in host", { "x-local-sign-in-host": "1", "cf-access-jwt-assertion": operator }],
  ] as const) assert.equal((await send(START_STOPS_SWITCH_API_PATH, { enabled: true }, headers)).status, 403, label);

  const turnedOn = await send(START_STOPS_SWITCH_API_PATH, { enabled: true });
  const onState = startStopsSwitchSchema.parse((turnedOn.body as { startStops: unknown }).startStops);
  assert.deepEqual([turnedOn.status, onState.state, onState.by, (await readViaMcp()).startStops.state], [200, "on", OPERATOR, "on"]);
  const reopened = new LiftedStopStore(filePath);
  assert.equal(reopened.startStops().state, "on");
  reopened.close();

  const legacyPath = join(dirname(filePath), "legacy-lifts.sqlite");
  const legacyLift = {
    id: "legacy-lift-1", subject: { kind: "start" as const, connectionId: "work", issueId: "uuid-CAI-1" }, ticket: "CAI-1",
    reasons: [{ reason: { kind: "blocker" as const, connectionId: "work", issueId: "uuid-CAI-8" }, text: "Blocked by CAI-8" }],
    why: "before switch", by: OPERATOR, at: "2027-01-15T18:30:00.000Z",
  };
  const legacyDb = new DatabaseSync(legacyPath);
  try {
    legacyDb.exec("CREATE TABLE lifts (id TEXT PRIMARY KEY NOT NULL, subject TEXT NOT NULL, record TEXT NOT NULL) STRICT; CREATE INDEX lifts_subject ON lifts (subject);");
    legacyDb.prepare("INSERT INTO lifts VALUES (?, ?, ?)").run(legacyLift.id, stopSubjectKey(legacyLift.subject), JSON.stringify(legacyLift));
  } finally { legacyDb.close(); }
  const migrated = new LiftedStopStore(legacyPath);
  try {
    assert.deepEqual([migrated.startStops().state, migrated.setStartStops(true, OPERATOR).state, migrated.list(legacyLift.subject).map(({ id }) => id)],
      ["off", "on", [legacyLift.id]]);
  } finally { migrated.close(); }

  const tamper = new DatabaseSync(filePath);
  tamper.exec("DROP TABLE lifts");
  tamper.close();
  const brokenHttp = liftedStopsSchema.parse((await send(LIFTED_STOPS_API_PATH)).body);
  const brokenMcp = await readViaMcp();
  assert.deepEqual([brokenHttp.liftsState, brokenHttp.lifts, brokenHttp.startStops.state], ["not-read", [], "on"]);
  assert.deepEqual([brokenMcp.liftsState, brokenMcp.lifts, brokenMcp.startStops.state], ["not-read", [], "on"]);
});

void test("waiting lines carry workBegan over HTTP and MCP", async (context) => {
  const world: World = { reasons: { "CAI-1": [A] }, holding: [A], workBegan: false };
  const machine = await host(context, world);
  for (const workBegan of [false, true]) {
    world.workBegan = workBegan;
    assert.deepEqual(
      [(await machine.waitingLines())[0]?.workBegan, (await machine.readViaMcp()).waiting[0]?.workBegan],
      [workBegan, workBegan],
      `workBegan=${String(workBegan)}`,
    );
  }
});

void test("pull request stops lift without Linear, refuse stale reasons, unliftable stops and agent sessions, re-answer on lift and take-back, and show in lifted_stops", async (context) => {
  const head = "a".repeat(40);
  const check101: MergeReason = {
    kind: "required-check", missing: "ci-result failed", owner: "pull-request-agent",
    check: { name: "ci-result", app: 17, answer: "failed", checkRun: 101, workflowRun: 500 },
  };
  const check102: MergeReason = {
    ...check101, check: { name: "ci-result", app: 17, answer: "failed", checkRun: 102, workflowRun: 501 },
  };
  const pull: PullWorld = { commit: head, branch: "main", reasons: [check101] };
  const conflictPull: PullWorld = {
    commit: head, branch: "main",
    reasons: [{ kind: "conflict", missing: "Resolve the merge conflict", owner: "pull-request-agent" }],
  };
  const queuePull: PullWorld = {
    commit: head, branch: "main",
    reasons: [{ kind: "in-merge-queue", missing: "GitHub is processing the pull request in the merge queue", owner: "github-ci" }],
  };
  const world: World = {
    reasons: {}, noLinear: true,
    pulls: { "trig-point/cairn#7": pull, "trig-point/cairn#8": conflictPull, "trig-point/cairn#9": queuePull },
  };
  const machine = await host(context, world);

  const initial = await machine.lookPull("trig-point/cairn", 7);
  assert.deepEqual(initial.holds, [{ text: "ci-result failed", liftable: true }]);
  assert.equal((await machine.waitingPullLines()).map(({ number }) => number).join(","), "7");
  assert.equal((await machine.readViaMcp()).waitingPullRequests.map(({ number }) => number).join(","), "7");

  for (const [number, expectedText] of [[8, "Resolve the merge conflict"], [9, "GitHub is processing the pull request in the merge queue"]] as const) {
    const view = await machine.lookPull("trig-point/cairn", number);
    assert.deepEqual(view.holds, [{ text: expectedText, liftable: false }]);
    assert.equal((await machine.send(LIFT_STOP_API_PATH, { subject: view.subject, digest: view.digest, why: "try anyway" })).status, 409);
  }

  const operator = await signIn();
  for (const [label, headers] of [
    ["lane credential", { authorization: "Bearer lane-token", "cf-access-jwt-assertion": operator }],
    ["host token", { authorization: `Bearer ${VALID_TOKEN}` }],
    ["expired session", { "cf-access-jwt-assertion": await signIn(-60) }],
    ["wrong origin", { origin: UNTRUSTED_ORIGIN, "cf-access-jwt-assertion": operator }],
    ["local sign-in host", { "x-local-sign-in-host": "1", "cf-access-jwt-assertion": operator }],
  ] as const) {
    assert.equal((await machine.send(LIFT_STOP_API_PATH, { subject: initial.subject, digest: initial.digest, why: "x" }, headers)).status, 403, label);
  }

  // Changed reasons between page lookup and lift click are refused.
  pull.reasons = [check102];
  assert.equal((await machine.send(LIFT_STOP_API_PATH, { subject: initial.subject, digest: initial.digest, why: "stale" })).status, 409);
  pull.reasons = [check101];

  // Session expiring while the pull request is read lifts nothing.
  pull.whileReading = () => { context.mock.method(Date, "now", () => 8_000_000_000_000); };
  assert.equal((await machine.send(LIFT_STOP_API_PATH, { subject: initial.subject, digest: initial.digest, why: "expired" })).status, 403);
  context.mock.restoreAll();
  delete pull.whileReading;

  // Lift succeeds, immediately re-answers as may-merge, clears waiting, and appears in lifted_stops.
  const lifted = await machine.send(LIFT_STOP_API_PATH, { subject: initial.subject, digest: initial.digest, why: "verified flake" });
  assert.equal(lifted.status, 200);
  const liftId = (lifted.body as { lift: { id: string } }).lift.id;
  assert.equal(machine.reanswers.length, 1);
  assert.equal((await machine.waitingPullLines()).some(({ number }) => number === 7), false);
  const mcp = await machine.readViaMcp();
  assert.equal(mcp.lifts.length, 1);
  assert.deepEqual(mcp.lifts[0]?.subject, initial.subject);
  assert.equal(mcp.lifts[0]?.agentStarted, null);

  // Repeating the same click returns the existing lift without duplicating or re-answering again.
  const again = await machine.send(LIFT_STOP_API_PATH, { subject: initial.subject, digest: initial.digest, why: "verified flake" });
  assert.equal(again.status, 200);
  assert.equal((again.body as { lift: { id: string } }).lift.id, liftId);
  assert.equal(machine.store.list().length, 1);
  assert.equal(machine.reanswers.length, 1);

  // Taking back the lift immediately re-answers asynchronously so the pull request waits again.
  const taken = await machine.send(TAKE_BACK_LIFT_API_PATH, { id: liftId });
  assert.equal(taken.status, 200);
  await Promise.all(machine.reanswerDone);
  assert.equal(machine.reanswers.length, 2);
  assert.equal((await machine.waitingPullLines()).some(({ number }) => number === 7), true);
  assert.equal((await machine.lookPull("trig-point/cairn", 7)).holds.length, 1);
});

void test("Only the operator can lift a PR size stop for its exact commit and counts", async (context) => {
  const size: MergeReason = {
    kind: "pr-size", missing: "Pull request has 601 changed lines, exceeding the 600-line ceiling",
    owner: "pull-request-agent", prSize: { lines: 601, limit: 600 },
  };
  const pull: PullWorld = { commit: "a".repeat(40), branch: "main", reasons: [size] };
  const machine = await host(context, { reasons: {}, noLinear: true, pulls: { "trig-point/cairn#7": pull } });
  const look = () => machine.lookPull("trig-point/cairn", 7);
  const view = await look();
  assert.deepEqual(view.holds, [{ text: size.missing, liftable: true }]);
  const request = { subject: view.subject, digest: view.digest, why: "Approved exception" };
  assert.equal((await machine.send(LIFT_STOP_API_PATH, request, { authorization: "Bearer lane-token", "cf-access-jwt-assertion": await signIn() })).status, 403);
  assert.equal((await machine.send(LIFT_STOP_API_PATH, request)).status, 200);
  assert.deepEqual((await look()).holds, []);
  assert.deepEqual((await machine.readViaMcp()).lifts[0]?.reasons[0]?.reason, { kind: "pr-size", lines: 601, limit: 600 });
  for (const prSize of [{ lines: 602, limit: 600 }, { lines: 601, limit: 500 }]) {
    pull.reasons = [{ ...size, prSize }];
    assert.equal((await look()).holds.length, 1);
  }
  pull.reasons = [size];
  pull.commit = "b".repeat(40);
  assert.equal((await look()).holds.length, 1);
});

void test("pull request stops treat unread checks and repairs as unread, canonicalize renamed repos, return 503 on unread, and keep waiting list fresh without blocking writes", async (context) => {
  const head = "c".repeat(40);
  const check101: MergeReason = {
    kind: "required-check", missing: "ci-result failed", owner: "pull-request-agent",
    check: { name: "ci-result", app: 17, answer: "failed", checkRun: 101, workflowRun: 500 },
  };
  let nowMs = 1_700_000_000_000;
  const hold = Promise.withResolvers<void>();
  const aliasPull: PullWorld = { repository: "trig-point/cairn", state: "OPEN", commit: head, branch: "main", reasons: [check101] };
  const unreadCheckPull: PullWorld = {
    commit: head, branch: "main",
    reasons: [{ kind: "required-check", missing: "ci-result could not be read (http-403)", owner: "github-ci", check: { name: "ci-result", app: 17, answer: "not-read", reason: "http-403" } }],
  };
  const unreadRepairPull: PullWorld = {
    commit: head, branch: "main",
    reasons: [{ kind: "repair-check", missing: "Could not read the repair check (offline)", owner: "orchestrator", repair: { result: "not-read", cause: "offline", pr: 12, head, targetBranch: "main", reviewDigest: "d1" } }],
  };
  const world: World = {
    reasons: {}, noLinear: true, now: () => nowMs, holdReanswer: hold.promise,
    pulls: {
      "old-org/cairn#10": aliasPull,
      "trig-point/cairn#10": aliasPull,
      "trig-point/cairn#11": unreadCheckPull,
      "trig-point/cairn#12": unreadRepairPull,
      "trig-point/cairn#13": { commit: head, branch: "main",
        reasons: [{ kind: "pr-size-not-read", missing: "Could not verify pull request size", owner: "orchestrator" }] },
    },
  };
  const machine = await host(context, world);

  // Unread required check and unread repair check land in unread (never holds) and cannot be lifted.
  for (const [number, text] of [[11, "ci-result could not be read (http-403)"], [12, "Could not read the repair check (offline)"], [13, "Could not verify pull request size"]] as const) {
    const view = await machine.lookPull("trig-point/cairn", number);
    assert.deepEqual(view.holds, []);
    assert.deepEqual(view.unread, [text]);
    assert.equal((await machine.send(LIFT_STOP_API_PATH, { subject: view.subject, digest: view.digest, why: "try" })).status, 409);
  }

  // Renamed/linked repository alias resolves to canonical repository for view, subject, digest, waiting list, and lift storage.
  const aliased = await machine.lookPull("old-org/cairn", 10);
  assert.equal(aliased.repository, "trig-point/cairn");
  assert.equal(aliased.subject?.repository, "trig-point/cairn");
  assert.deepEqual((await machine.waitingPullLines()).filter(({ number }) => number === 10).map(({ repository }) => repository), ["trig-point/cairn"]);

  // Unread pull request on POST returns 503, not 409.
  aliasPull.notRead = "http-503";
  assert.equal((await machine.send(LIFT_STOP_API_PATH, { subject: aliased.subject, digest: aliased.digest, why: "verified" })).status, 503);
  delete aliasPull.notRead;

  // Lift returns 200 without awaiting remote re-answer and immediately clears local waiting list.
  const lifted = await machine.send(LIFT_STOP_API_PATH, { subject: aliased.subject, digest: aliased.digest, why: "verified" });
  assert.equal(lifted.status, 200);
  const liftId = (lifted.body as { lift: { id: string } }).lift.id;
  assert.equal((await machine.waitingPullLines()).some(({ number }) => number === 10), false);
  assert.equal(machine.store.list({ kind: "merge", repository: "trig-point/cairn", number: 10, targetBranch: "main", commit: head }).length, 1);

  // Take-back returns 200 without blocking on remote re-answer, keeps PR waiting even if re-answer returns not-read, and logs diagnostic.
  world.reanswerOutcome = { kind: "not-read", reason: "github-down" };
  const taken = await machine.send(TAKE_BACK_LIFT_API_PATH, { id: liftId });
  assert.equal(taken.status, 200);
  assert.equal((await machine.waitingPullLines()).some(({ number }) => number === 10), true);
  hold.resolve();
  await Promise.all(machine.reanswerDone);
  assert.ok(machine.diagnostics.some((line) => line.includes("after take-back") && line.includes("github-down")));
  assert.equal((await machine.waitingPullLines()).some(({ number }) => number === 10), true);

  // Repeated take-back of an already taken-back lift does not re-trigger reanswer or overwrite waiting state.
  const reanswerCountBefore = machine.reanswers.length;
  const repeatTaken = await machine.send(TAKE_BACK_LIFT_API_PATH, { id: liftId });
  assert.equal(repeatTaken.status, 200);
  assert.equal(machine.reanswers.length, reanswerCountBefore);

  // Taking back a historical lift for an older commit does not overwrite an existing waiting entry for the current commit.
  const olderCommit = "d".repeat(40);
  const historical = machine.store.liftMerge({
    subject: { kind: "merge", repository: "trig-point/cairn", number: 10, targetBranch: "main", commit: olderCommit },
    why: "old commit lift", by: OPERATOR,
    entries: [{ reason: { kind: "required-check", name: "ci-result", app: 17, checkRun: 90, workflowRun: 400, answer: "failed" }, text: "old failed" }],
  });
  assert.ok(historical !== undefined);
  assert.equal((await machine.send(TAKE_BACK_LIFT_API_PATH, { id: historical.id })).status, 200);
  assert.equal((await machine.waitingPullLines()).find(({ number }) => number === 10)?.commit, head);

  // Closed PR is removed from waitingPullRequests and cannot be lifted; duplicate unliftable text is deduped and busy maps cleanly.
  aliasPull.state = "CLOSED";
  const closedView = await machine.lookPull("trig-point/cairn", 10);
  assert.equal(closedView.subject, undefined);
  assert.deepEqual(closedView.holds, []);
  assert.deepEqual(closedView.unread, ["Pull request is closed"]);
  assert.equal((await machine.send(LIFT_STOP_API_PATH, { subject: aliased.subject, digest: aliased.digest, why: "closed" })).status, 409);
  assert.equal((await machine.waitingPullLines()).some(({ number }) => number === 10), false);
  assert.equal((await machine.waitingPullLines()).some(({ number }) => number === 11), true);

  aliasPull.state = "OPEN";
  aliasPull.reasons = [
    { kind: "mergeable-unknown", missing: "GitHub is still determining whether the pull request can merge", owner: "github-ci" },
    { kind: "required-check", missing: "GitHub is still determining whether the pull request can merge", owner: "github-ci", check: { name: "ci-result", app: 17, answer: "running", reason: "mergeable-unknown" } },
  ];
  assert.deepEqual((await machine.lookPull("trig-point/cairn", 10)).holds, [
    { text: "GitHub is still determining whether the pull request can merge", liftable: false },
  ]);
  aliasPull.notRead = "busy";
  assert.deepEqual((await machine.lookPull("trig-point/cairn", 10)).unread, ["Host is busy, try again"]);
  delete aliasPull.notRead;

  nowMs += 8 * 24 * 60 * 60 * 1_000;
  assert.deepEqual(await machine.waitingPullLines(), []);
});


void test("lift, take back and the start switch refuse a signed-in write without the active key", async context => {
  const machine = await host(context, { reasons: { "CAI-1": [A] }, personKey: true });
  const { subject, digest } = await machine.look("CAI-1");
  for (const [path, fields] of [
    [LIFT_STOP_API_PATH, { ticket: "CAI-1", subject, digest, why: "test" }],
    [TAKE_BACK_LIFT_API_PATH, { id: "lift" }],
    [START_STOPS_SWITCH_API_PATH, { enabled: true }],
  ] as const) {
    assert.deepEqual(await machine.send(path, fields), { status: 403, body: { error: PERSON_CHECK_UNCHANGED } }, path);
  }
  assert.equal((await machine.list()).length, 0);
  assert.equal(machine.store.startStops().state, "off");
});

void test("a lift rechecks the stop after a concurrent take-back during confirmation", async context => {
  const world: World = { reasons: { "CAI-1": [A] } };
  const machine = await host(context, world);
  const { subject, digest } = await machine.look("CAI-1");
  const input = { ticket: "CAI-1", subject, digest, why: "test" };
  assert.equal((await machine.send(LIFT_STOP_API_PATH, input)).status, 200);
  const [lift] = await machine.list();
  world.beforePerson = () => {
    machine.store.takeBackWithStatus(lift!.id, OPERATOR);
    world.reasons["CAI-1"] = [];
  };
  assert.equal((await machine.send(LIFT_STOP_API_PATH, input)).status, 409);
  assert.ok((await machine.list())[0]?.takenBack);
});
