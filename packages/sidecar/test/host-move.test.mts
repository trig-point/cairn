import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { before, type TestContext } from "node:test";
import { HOST_MOVE_FILE_NAME, HOST_MOVE_YES_FILE_NAME, MOVE_PLAN_VALID_MILLISECONDS, movePlanDigest, readMoveYes, writeHostMove, type HostMove } from "@cairn/contract/host-move";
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
  leftovers: [], wayBack: "The same move, the other way", waitsForWindowsSignIn: false, madeAt: at(-60),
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

async function host(context: TestContext, { withAccess = true } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-host-move-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const { recordPath } = resolveHostRecordPaths(environment);
  const folder = dirname(recordPath);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const config = sidecarConfig({ access: withAccess, authToken: VALID_TOKEN });
  const sidecar = await startHandshakeTestSidecar(
    config.access === undefined ? config : { ...config, access: { ...config.access, operatorEmail: OPERATOR } },
    { accessKeySet: keySet, hostMove: createHostMoveRoute({ origin: ALLOWED_ORIGIN, environment, now: () => NOW, onDiagnostic: () => undefined }) },
  );
  context.after(() => closeTestSidecar(sidecar));
  const base = `http://${sidecar.address.host}:${String(sidecar.address.port)}`;
  const send = async (path: string, headers: Record<string, string>, body?: object) => {
    const response = await fetch(base + path, body === undefined ? { headers }
      : { method: "POST", headers: { origin: ALLOWED_ORIGIN, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as unknown };
  };
  return {
    environment, folder, recordPath, offer: (move: HostMove) => writeHostMove(move, environment),
    look: async () => send(MOVE_VIEW_API_PATH, { "cf-access-jwt-assertion": await signIn(OPERATOR) }),
    pull: async (digest: string, headers?: Record<string, string>) => send(MOVE_YES_API_PATH, headers ?? { "cf-access-jwt-assertion": await signIn(OPERATOR) }, { digest }),
  };
}

void test("only the operator's valid Access sign-in on the public page gives a yes", async (context) => {
  const operator = await signIn(OPERATOR);
  const rows: ReadonlyArray<Readonly<{ name: string; headers: Record<string, string>; withAccess?: boolean }>> = [
    { name: "the local token", headers: { authorization: `Bearer ${VALID_TOKEN}` } },
    { name: "the local token on a host without Access", headers: { authorization: `Bearer ${VALID_TOKEN}` }, withAccess: false },
    { name: "the local token beside a sign-in", headers: { authorization: `Bearer ${VALID_TOKEN}`, "cf-access-jwt-assertion": operator } },
    { name: "an expired sign-in", headers: { "cf-access-jwt-assertion": await signIn(OPERATOR, -60) } },
    { name: "somebody else's sign-in", headers: { "cf-access-jwt-assertion": await signIn("other@cairn.invalid") } },
    { name: "another page", headers: { origin: UNTRUSTED_ORIGIN, "cf-access-jwt-assertion": operator } },
  ];
  for (const { name, headers, withAccess = true } of rows) {
    const machine = await host(context, { withAccess });
    await machine.offer(waiting);
    assert.equal((await machine.pull(movePlanDigest(plan), headers)).status, 403, name);
    assert.equal(await readMoveYes(machine.environment), undefined, name);
  }
});

void test("a yes counts only for the plan on the screen, in time and while the move program waits", async (context) => {
  const rows: ReadonlyArray<Readonly<{ name: string; now?: HostMove; refused?: string }>> = [
    { name: "nothing changed", now: waiting },
    { name: "a lane became idle and saved a file", now: { ...waiting, plan: { ...plan, agents: [{ ...plan.agents[0]!, busy: false, unsavedFiles: 2 }] } } },
    { name: "the same plan with its fields in another order", now: { ...waiting, plan: Object.fromEntries(Object.entries(plan).reverse()) as MovePlan } },
    { name: "one more lane ends", now: { ...waiting, plan: { ...plan, agents: [...plan.agents, { ...plan.agents[0]!, name: "lane-two" }] } }, refused: "changed" },
    { name: "another target", now: { ...waiting, plan: { ...plan, to: { nodeId: "node-three", name: "Machine three" } } }, refused: "changed" },
    { name: "no plan", refused: "changed" },
    { name: "the program is silent for 30 seconds", now: { ...waiting, seenAt: at(-30) }, refused: "program-silent" },
    { name: "the time is over", now: { ...waiting, plan: { ...plan, madeAt: new Date(NOW - MOVE_PLAN_VALID_MILLISECONDS).toISOString() } }, refused: "time-over" },
  ];
  for (const { name, now, refused } of rows) {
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
      assert.equal(moveYesRefusalSchema.parse(answer.body).refused, refused, name);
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

void test("a plan or yes file that can't be used is an error with its reason, never a missing move", async (context) => {
  for (const name of [HOST_MOVE_FILE_NAME, HOST_MOVE_YES_FILE_NAME]) {
    const machine = await host(context);
    await machine.offer(waiting);
    await writeFile(join(machine.folder, name), "{", { mode: 0o600 });
    for (const answer of [await machine.look(), await machine.pull(movePlanDigest(plan))]) {
      assert.equal(answer.status, 503, name);
      assert.ok((answer.body as { error: string }).error.includes(name), name);
    }
  }
});
