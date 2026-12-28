import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { writeFileSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { before, type TestContext } from "node:test";
import { HOST_MOVE_FILE_NAME, HOST_MOVE_YES_FILE_NAME, MOVE_PLAN_VALID_MILLISECONDS, movePlanDigest, readMoveYes, writeHostMove, type HostMove } from "@cairn/contract/host-move";
import { LOCAL_SIGN_IN_PATH } from "@cairn/contract";
import { MOVE_VIEW_API_PATH, MOVE_YES_API_PATH, moveViewSchema, moveYesRefusalSchema, type MovePlan } from "@cairn/contract/host-move-view";
import { resolveHostRecordPaths } from "@cairn/contract/host-record";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { createHostMoveRoute } from "../src/host-move.ts";
import { ACCESS_AUDIENCE_TAG, ACCESS_TEAM_DOMAIN, ALLOWED_ORIGIN, closeTestSidecar, sidecarConfig, startHandshakeTestSidecar, UNTRUSTED_ORIGIN, VALID_TOKEN } from "./helpers.mts";

const OPERATOR = "operator@cairn.invalid";
const NOW = Date.parse("2027-01-15T18:30:00.000Z");
const at = (secondsFromNow: number) => new Date(NOW + secondsFromNow * 1_000).toISOString();

const plan: MovePlan = {
  role: "host", from: { nodeId: "node-one", name: "Machine one" }, to: { nodeId: "node-two", name: "Machine two" },
  moves: ["Corpus"], away: { minutes: 12, measuredAt: at(-3_600) }, copyCheckedAt: at(-60), modelCalls: "go-on",
  agents: [{ name: "lane-one", machine: "Machine one", kind: "lane", ends: true, busy: true, unsavedFiles: 3 }],
  leftovers: [], notReported: [], wayBack: "The same move, the other way", waitsForWindowsSignIn: false, madeAt: at(-60),
};
const waiting: HostMove = { plan, seenAt: at(-5) };

let keySet: JWTVerifyGetKey;
let signIn: (email: string, expiresInSeconds?: number) => Promise<string>;
before(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  keySet = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: "test", alg: "RS256", use: "sig" }] });
  signIn = (email, expiresInSeconds = 3_600) => {
    const seconds = Math.floor(Date.now() / 1_000);
    return new SignJWT({ type: "app", email }).setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuer(`https://${ACCESS_TEAM_DOMAIN}`)
      .setAudience(ACCESS_AUDIENCE_TAG).setIssuedAt(seconds - 7_200).setExpirationTime(seconds + expiresInSeconds).sign(privateKey);
  };
});

type Hooks = Readonly<{ withAccess?: boolean; /** Runs whenever the route asks for the time. */ onTime?: (folder: string) => void; report?: (line: string) => void }>;

async function host(context: TestContext, { withAccess = true, onTime, report }: Hooks = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-host-move-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const { recordPath } = resolveHostRecordPaths(environment);
  const folder = dirname(recordPath);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const config = sidecarConfig({ access: withAccess, authToken: VALID_TOKEN });
  const sidecar = await startHandshakeTestSidecar(
    config.access === undefined ? config : { ...config, access: { ...config.access, operatorEmail: OPERATOR } },
    { accessKeySet: keySet, hostMove: createHostMoveRoute({ origin: ALLOWED_ORIGIN, environment, now: () => { onTime?.(folder); return NOW; }, onDiagnostic: (line) => report?.(line) }) },
  );
  context.after(() => closeTestSidecar(sidecar));
  const base = `http://${sidecar.address.host}:${String(sidecar.address.port)}`;
  const send = async (path: string, headers: Record<string, string>, body?: object) => {
    const response = await fetch(base + path, body === undefined ? { headers }
      : { method: "POST", headers: { origin: ALLOWED_ORIGIN, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as unknown };
  };
  return {
    own: `http://localhost:${String(sidecar.address.port)}`,
    environment, folder, recordPath, offer: (move: HostMove) => writeHostMove(move, environment),
    askSignIn: (headers: Record<string, string>) => send(LOCAL_SIGN_IN_PATH, headers),
    look: async (headers?: Record<string, string>) => send(MOVE_VIEW_API_PATH, headers ?? { "cf-access-jwt-assertion": await signIn(OPERATOR) }),
    pull: async (digest: string, headers?: Record<string, string>) => send(MOVE_YES_API_PATH, headers ?? { "cf-access-jwt-assertion": await signIn(OPERATOR) }, { digest }),
  };
}

void test("only the operator's valid Access sign-in on the public page gives a yes", async (context) => {
  const operator = await signIn(OPERATOR);
  const rows: ReadonlyArray<Readonly<{ name: string; headers: Record<string, string>; withAccess?: boolean }>> = [
    { name: "no sign-in", headers: {} },
    { name: "the local token", headers: { authorization: `Bearer ${VALID_TOKEN}` } },
    { name: "the local token on a host without Access", headers: { authorization: `Bearer ${VALID_TOKEN}` }, withAccess: false },
    { name: "the local token beside a sign-in", headers: { authorization: `Bearer ${VALID_TOKEN}`, "cf-access-jwt-assertion": operator } },
    { name: "an expired sign-in", headers: { "cf-access-jwt-assertion": await signIn(OPERATOR, -60) } },
    { name: "somebody else's sign-in", headers: { "cf-access-jwt-assertion": await signIn("other@cairn.invalid") } },
    { name: "another page", headers: { origin: UNTRUSTED_ORIGIN, "cf-access-jwt-assertion": operator } },
    { name: "another page on this computer", headers: { origin: "own", "cf-access-jwt-assertion": operator } },
  ];
  for (const { name, headers, withAccess = true } of rows) {
    const machine = await host(context, { withAccess });
    await machine.offer(waiting);
    // With Access the host's own address is no page that saves.
    const sent = headers["origin"] === "own" ? { ...headers, origin: machine.own } : headers;
    assert.equal((await machine.pull(movePlanDigest(plan), sent)).status, 403, name);
    if (!name.startsWith("another page")) assert.deepEqual(await machine.look(headers), { status: 403, body: { error: "Operator sign-in required" } }, `${name}: no plan either`);
    assert.equal(await readMoveYes(machine.environment), undefined, name);
  }
});

void test("a host without local sign-in says how it signs people in too", async (context) => {
  const withAccess = await host(context);
  assert.deepEqual(await withAccess.askSignIn({ "cf-access-jwt-assertion": await signIn(OPERATOR) }), { status: 200, body: { mode: "access", person: true } });
  for (const headers of [{}, { authorization: `Bearer ${VALID_TOKEN}` }, { "cf-access-jwt-assertion": await signIn("other@cairn.invalid") }]) {
    assert.deepEqual(await withAccess.askSignIn(headers as Record<string, string>), { status: 200, body: { mode: "access", person: false } });
  }
  const without = await host(context, { withAccess: false });
  assert.deepEqual(await without.askSignIn({}), { status: 200, body: { mode: "passphrase", person: false } });
});

void test("a sign-in that ends before the yes is saved gives none", async (context) => {
  // The sign-in is checked first; the clock passes its end when the route asks for the time.
  const machine = await host(context, { onTime: () => { context.mock.timers.reset(); context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2 * 3_600_000 }); } });
  await machine.offer(waiting);
  const headers = { "cf-access-jwt-assertion": await signIn(OPERATOR) };
  assert.equal((await machine.pull(movePlanDigest(plan), headers)).status, 403);
  assert.equal(await readMoveYes(machine.environment), undefined);
});

void test("a yes counts only for the plan on the screen, in time and while the move program waits", async (context) => {
  const rows: ReadonlyArray<Readonly<{ name: string; now?: HostMove; refused?: string; because?: string }>> = [
    { name: "nothing changed", now: waiting },
    { name: "a lane became idle and saved a file", now: { ...waiting, plan: { ...plan, agents: [{ ...plan.agents[0]!, busy: false, unsavedFiles: 2 }] } } },
    { name: "the same plan with its fields in another order", now: { ...waiting, plan: Object.fromEntries(Object.entries(plan).reverse()) as MovePlan } },
    { name: "one more lane ends", now: { ...waiting, plan: { ...plan, agents: [...plan.agents, { ...plan.agents[0]!, name: "lane-two" }] } }, refused: "changed" },
    { name: "the lane no longer ends", now: { ...waiting, plan: { ...plan, agents: [{ ...plan.agents[0]!, ends: false }] } }, refused: "changed" },
    { name: "another target", now: { ...waiting, plan: { ...plan, to: { nodeId: "node-three", name: "Machine three" } } }, refused: "changed" },
    { name: "no plan", refused: "changed" },
    { name: "the program is silent for 30 seconds", now: { ...waiting, seenAt: at(-30) }, refused: "program-silent" },
    { name: "a sign of life from the future", now: { ...waiting, seenAt: at(5) }, refused: "program-silent" },
    { name: "the program's last check failed", now: { ...waiting, checkFailed: { reason: "Machine two has not reported.", at: at(-29) } }, refused: "check-failed", because: "Machine two has not reported." },
    { name: "the check failed and then the program fell silent", now: { ...waiting, seenAt: at(-60), checkFailed: { reason: "Machine two has not reported.", at: at(-30) } }, refused: "program-silent" },
    { name: "a plan from the future", now: { ...waiting, plan: { ...plan, madeAt: at(3_600) } }, refused: "time-over" },
    { name: "the time is over", now: { ...waiting, plan: { ...plan, madeAt: new Date(NOW - MOVE_PLAN_VALID_MILLISECONDS).toISOString() } }, refused: "time-over" },
  ];
  for (const { name, now, refused, because } of rows) {
    const machine = await host(context);
    if (now !== undefined) await machine.offer(now);
    const shown = refused === "time-over" ? now!.plan : plan;
    const answer = await machine.pull(movePlanDigest(shown));
    const yes = await readMoveYes(machine.environment);
    if (refused === undefined) {
      assert.partialDeepStrictEqual(moveViewSchema.parse(answer.body), { kind: "given", at: at(0), programSilent: false }, name);
      assert.equal(movePlanDigest(now!.plan), movePlanDigest(plan), `${name}: the program finds its own plan in the yes`);
      assert.deepEqual(yes, { version: 1, digest: movePlanDigest(plan), by: OPERATOR, how: "button", at: at(0) }, name);
    } else {
      assert.equal(answer.status, 409, name);
      const refusal = moveYesRefusalSchema.parse(answer.body);
      assert.equal(refusal.refused, refused, name);
      assert.equal(refusal.view.kind === "waiting" ? refusal.view.because : undefined, because, name);
      assert.equal(yes, undefined, name);
    }
    await assert.rejects(access(machine.recordPath), { code: "ENOENT" }, `${name}: the sidecar writes no record`);
  }
});

void test("a second yes changes nothing, and a yes the program refused is asked again with its reason", async (context) => {
  const machine = await host(context);
  await machine.offer(waiting);
  await machine.pull(movePlanDigest(plan));
  const file = join(machine.folder, HOST_MOVE_YES_FILE_NAME);
  const first = await readFile(file, "utf8");
  const second = await machine.pull(movePlanDigest(plan));
  assert.equal(moveYesRefusalSchema.parse(second.body).refused, "already-given");
  assert.equal(await readFile(file, "utf8"), first);

  const next = { ...plan, madeAt: at(-1) };
  await machine.offer({ plan: next, seenAt: at(0), lastRefusal: "Machine two is not connected." });
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body),
    { kind: "ready", digest: movePlanDigest(next), lastRefusal: "Machine two is not connected." });
});

void test("the move program may write its file while a yes is being answered", async (context) => {
  const heartbeat = await host(context, { onTime: (folder) => writeFileSync(join(folder, HOST_MOVE_FILE_NAME), JSON.stringify({ version: 1, plan, seenAt: at(1) })) });
  await heartbeat.offer(waiting);
  assert.partialDeepStrictEqual(await heartbeat.look(), { status: 200, body: { kind: "ready" } }, "a heartbeat after the read is no sign of life from the future");

  const replaced = await host(context, { onTime: (folder) => writeFileSync(join(folder, HOST_MOVE_FILE_NAME), "{") });
  await replaced.offer(waiting);
  assert.partialDeepStrictEqual(await replaced.pull(movePlanDigest(plan)), { status: 200, body: { kind: "given", at: at(0) } }, "a saved yes is answered as given");
});

void test("a plan or yes file that can't be used is a fixed error, never a missing move, and only the log names the file", async (context) => {
  for (const name of [HOST_MOVE_FILE_NAME, HOST_MOVE_YES_FILE_NAME]) {
    const lines: string[] = [];
    const machine = await host(context, { report: (line) => lines.push(line) });
    await machine.offer(waiting);
    await writeFile(join(machine.folder, name), "private words", { mode: 0o600 });
    for (const answer of [await machine.look(), await machine.pull(movePlanDigest(plan))]) {
      assert.deepEqual(answer, { status: 503, body: { error: "The move plan can't be read" } }, name);
    }
    assert.deepEqual(lines, Array(2).fill(`move request failed: ${name}: not valid JSON`));
    assert.equal(await readFile(join(machine.folder, name), "utf8"), "private words");
    await rm(join(machine.folder, name));
    assert.equal(await readMoveYes(machine.environment), undefined, name);
  }
});
