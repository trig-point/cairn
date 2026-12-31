import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { writeFileSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { before, type TestContext } from "node:test";
import { HOST_MOVE_FILE_NAME, HOST_MOVE_VIEW_FILE_NAME, HOST_MOVE_YES_FILE_NAME, MOVE_PLAN_VALID_MILLISECONDS, movePlanDigest, readMoveYes, readSavedMoveView, saveMoveView, writeHostMove, type HostMove } from "@cairn/contract/host-move";
import { LOCAL_SIGN_IN_PATH } from "@cairn/contract";
import { MOVE_STOP_API_PATH, MOVE_VIEW_API_PATH, MOVE_YES_API_PATH, moveViewSchema, moveYesRefusalSchema, type MovePlan, type MoveStop } from "@cairn/contract/host-move-view";
import { recordMoveOutcome, recordOpenMove, resolveHostRecordPaths } from "@cairn/contract/host-record";
import { openProgramRun, readProgramRun, readRoleMoveDecision, resolveProgramRunPath, ROLE_MOVE_RUN, saveProgramRun, type ProgramRun } from "@cairn/contract/program-run";
import { localRecordCopy, resolveRoleMoveLockPath, roleMoveServiceTarget, roleMoveSteps, runRoleMove, tryTakeRunLock, type RoleMoveParts } from "@cairn/host-service";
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
    { accessKeySet: keySet, hostMove: createHostMoveRoute({ hostMode: "web-address", origin: ALLOWED_ORIGIN, environment, now: () => { onTime?.(folder); return NOW; }, onDiagnostic: (line) => report?.(line) }) },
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
    stop: async (move: MoveStop, headers?: Record<string, string>) => send(MOVE_STOP_API_PATH, headers ?? { "cf-access-jwt-assertion": await signIn(OPERATOR) }, move),
  };
}

void test("the local token cannot stop a move, even alongside the operator sign-in", async (context) => {
  const machine = await host(context);
  const run = await openProgramRun({ run: ROLE_MOVE_RUN, id: "host-1", steps: ["open", "started"] }, machine.environment);
  const move = { id: run.id, startedAt: run.startedAt };
  const local = { authorization: `Bearer ${VALID_TOKEN}` };
  assert.equal((await machine.stop(move, local)).status, 403);
  assert.equal((await machine.stop(move, { ...local, "cf-access-jwt-assertion": await signIn(OPERATOR) })).status, 403);
  assert.equal((await machine.stop(move, { origin: UNTRUSTED_ORIGIN, "cf-access-jwt-assertion": await signIn(OPERATOR) })).status, 403);
  assert.equal((await machine.stop(move, { "cf-access-jwt-assertion": await signIn(OPERATOR, -60) })).status, 403);
  assert.equal(await readRoleMoveDecision(run, machine.environment), undefined);
});

void test("a signed-in operator can save the go-back decision for the move shown", async (context) => {
  const machine = await host(context);
  const run = await openProgramRun({ run: ROLE_MOVE_RUN, id: "host-1", steps: ["open", "started"] }, machine.environment);
  const move = { id: run.id, startedAt: run.startedAt };
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { stop: move });
  for (const stale of [{ ...move, id: "host-2" }, { ...move, startedAt: at(-10) }]) {
    assert.deepEqual(await machine.stop(stale), { status: 409, body: { result: "changed" } });
    assert.equal(await readRoleMoveDecision(run, machine.environment), undefined);
  }
  assert.deepEqual(await machine.stop(move), { status: 200, body: { result: "accepted" } });
  assert.equal(await readRoleMoveDecision(run, machine.environment), "go-back");
  assert.equal("stop" in moveViewSchema.parse((await machine.look()).body), false);
});

void test("a plan left on disk during rollback cannot receive a fresh yes", async (context) => {
  const machine = await host(context);
  await machine.offer(waiting);
  const opened = await openProgramRun({ run: ROLE_MOVE_RUN, id: "host-1", steps: ["wait-for-yes", "started"] }, machine.environment);
  const run = { ...opened, startedAt: at(-120) };
  await saveProgramRun(run, machine.environment);
  const move = { id: run.id, startedAt: run.startedAt };
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "ready", stop: move });
  for (const reason of ["The operator asked to go back.", "The copy failed."]) {
    await saveProgramRun({ ...run, direction: "back", directionAt: at(-2), reason }, machine.environment);
    assert.equal(moveViewSchema.parse((await machine.look()).body).kind, "journal", reason);
    assert.equal((await machine.pull(movePlanDigest(plan))).status, 409, reason);
    assert.equal(await readMoveYes(machine.environment), undefined, reason);
  }
});

void test("a held move decision lock returns busy and lets the operator retry", async (context) => {
  const machine = await host(context);
  const run = await openProgramRun({ run: ROLE_MOVE_RUN, id: "host-1", steps: ["open", "started"] }, machine.environment);
  const move = { id: run.id, startedAt: run.startedAt };
  const held = await tryTakeRunLock(resolveRoleMoveLockPath(machine.environment, "decision"));
  assert.equal(held.kind, "held");
  try {
    assert.deepEqual(await machine.stop(move), { status: 409, body: { result: "busy" } });
    assert.equal(await readRoleMoveDecision(run, machine.environment), undefined);
  } finally {
    held.lock.release();
  }
  assert.deepEqual(await machine.stop(move), { status: 200, body: { result: "accepted" } });
});

void test("the recorded switch wins while the journal still shows the step in progress", async (context) => {
  const machine = await host(context);
  const entry = { role: "host", number: 1, machine: "node-two", previousMachine: "node-one", at: at(-60), by: OPERATOR, how: "button" } as const;
  await recordOpenMove(entry, machine.environment);
  const run = await openProgramRun({ run: ROLE_MOVE_RUN, id: "host-1", steps: ["open", "started"] }, machine.environment);
  const move = { id: run.id, startedAt: run.startedAt };
  await saveProgramRun({ ...run, recordAt: entry.at, steps: run.steps.map(step => ({ ...step,
    state: step.name === "started" ? "begun" : "finished", at: run.startedAt })) }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { stop: move });
  await recordMoveOutcome(entry, "started", machine.environment);
  assert.equal("stop" in moveViewSchema.parse((await machine.look()).body), false);
  assert.deepEqual(await machine.stop(move), { status: 409, body: { result: "too-late" } });
  assert.equal(await readRoleMoveDecision(run, machine.environment), undefined);
});

void test("browser stops before, during and after reversible work use the runner's normal undo", async (context) => {
  for (const phase of ["before", "during", "after", "failure"] as const) {
    const machine = await host(context);
    const entry = { role: "gateways", number: 1, machine: "node-two", previousMachine: "node-one", at: at(-60), by: OPERATOR, how: "button" } as const;
    const copy = localRecordCopy("node-one", machine.environment);
    const actions: string[] = [];
    let copied = false;
    const stop = async () => {
      const result = await machine.stop({ id: run.id, startedAt: run.startedAt });
      assert.deepEqual(result, { status: 200, body: { result: "accepted" } }, phase);
      actions.push("stop requested");
    };
    const parts: RoleMoveParts = {
      reference: entry, entry: () => Promise.resolve(entry), copies: { host: copy, old: copy, new: copy },
      prepare: [], isOldRunning: () => Promise.resolve(true), startOldAgain: () => Promise.resolve(),
      move: [{
        name: "copy-state",
        async isDone() {
          if (phase === "after" && copied) await stop();
          return copied;
        },
        async run() {
          actions.push("copy began");
          if (phase === "during" || phase === "failure") await stop();
          if (phase === "failure") throw new Error("Copy failed after the stop was saved");
          copied = true;
          actions.push("copy finished");
        },
        undo() { actions.push("copy undone"); return Promise.resolve(); },
      }],
      start: [{ name: "start-destination", isDone: () => Promise.resolve(false),
        run: () => Promise.reject(new Error("Started the destination after an accepted stop")), undo: () => Promise.resolve() }],
      forgetPlan: () => Promise.resolve(), isOldGivenUp: () => Promise.resolve(false), report: () => undefined,
    };
    const run = await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: roleMoveSteps(parts).map(({ name }) => name) }, machine.environment);
    if (phase === "before") await stop();
    const result = await runRoleMove({ request: { ...entry, targetMachine: entry.machine }, environment: machine.environment,
      target: roleMoveServiceTarget("darwin"), manager: {}, steps: { gateways: () => parts } });
    assert.equal(result.outcome, "went-back", phase);
    assert.partialDeepStrictEqual(await readProgramRun(ROLE_MOVE_RUN, machine.environment), {
      kind: "run", run: { end: "went-back", reason: "The operator asked to go back." },
    }, phase);
    const expected = {
      before: ["stop requested"], during: ["copy began", "stop requested", "copy finished", "copy undone"],
      after: ["copy began", "copy finished", "stop requested", "copy undone"],
      failure: ["copy began", "stop requested", "copy undone"],
    };
    assert.deepEqual(actions, expected[phase], phase);
  }
});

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
  assert.deepEqual(await withAccess.askSignIn({ "cf-access-jwt-assertion": await signIn(OPERATOR) }), { status: 200, body: { mode: "access", person: true, hostMode: "web-address" } });
  for (const headers of [{}, { authorization: `Bearer ${VALID_TOKEN}` }, { "cf-access-jwt-assertion": await signIn("other@cairn.invalid") }]) {
    assert.deepEqual(await withAccess.askSignIn(headers as Record<string, string>), { status: 200, body: { mode: "access", person: false, hostMode: "web-address" } });
  }
  const without = await host(context, { withAccess: false });
  assert.deepEqual(await without.askSignIn({}), { status: 200, body: { mode: "local", person: false, hostMode: "web-address" } });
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

void test("concurrent yes requests keep one agreed plan", async (context) => {
  const machine = await host(context);
  await machine.offer(waiting);
  await saveProgramRun({ version: 1, run: ROLE_MOVE_RUN, id: "host-1", startedAt: at(-120), direction: "forward", reason: null, end: null,
    steps: [{ name: "wait-for-yes", state: "begun", at: at(-61), reason: null }] }, machine.environment);
  const answers = await Promise.all([machine.pull(movePlanDigest(plan)), machine.pull(movePlanDigest(plan))]);
  assert.deepEqual(answers.map(answer => answer.status).sort(), [200, 409]);
  assert.equal(moveYesRefusalSchema.parse(answers.find(answer => answer.status === 409)!.body).refused, "already-given");
  assert.equal(await readSavedMoveView(machine.environment), undefined);
  assert.equal((await readMoveYes(machine.environment))?.at, at(0));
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

void test("after yes the journal supplies steps, outcome and sign of life", async (context) => {
  const machine = await host(context);
  await machine.offer({ ...waiting, seenAt: at(-100) });
  const run: ProgramRun = { version: 1, run: ROLE_MOVE_RUN, id: "host-1", startedAt: at(-120), direction: "forward", reason: null, end: null,
    steps: [{ name: "check-installs", state: "finished", at: at(-60), reason: null },
      { name: "switch", state: "begun", at: at(-5), reason: null }, { name: "done", state: "waiting", at: null, reason: null }] };
  await saveProgramRun(run, machine.environment);
  await machine.offer(waiting);
  await machine.pull(movePlanDigest(plan));
  await machine.offer({ ...waiting, seenAt: at(-100) });
  const journalPath = resolveProgramRunPath(ROLE_MOVE_RUN, machine.environment);
  await saveProgramRun({ ...run, steps: run.steps.map(step => step.name === "switch" ? { ...step, state: "waiting", at: null } : step) }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "given", progress: { switchBegun: false } });
  await saveProgramRun(run, machine.environment);
  await utimes(journalPath, new Date(at(-5)), new Date(at(-5)));
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "given", programSilent: false,
    progress: { switchBegun: true, end: null, steps: [{ label: "Check installs", state: "done" }, { label: "Switch", state: "now" }, { label: "Done", state: "waiting" }] } });
  await utimes(journalPath, new Date(at(-60)), new Date(at(-60)));
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "given", programSilent: true });
  await saveProgramRun({ ...run, steps: [...run.steps, { name: "started", state: "finished", at: at(-5), reason: null }] }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "given", progress: { started: true } });
  await saveProgramRun({ ...run, end: "completed", agentsWithoutHandoff: [{ name: "lane-one", machine: "node-one" }],
    summary: { awayMilliseconds: 15_000, connectedMachines: 3, oldCopyKept: true },
    steps: run.steps.map(step => ({ ...step, state: "finished" })) }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "given", programSilent: false,
    progress: { end: "moved", agentsWithoutHandoff: [{ name: "lane-one", machine: "node-one" }],
      summary: { awayMilliseconds: 15_000, connectedMachines: 3, oldCopyKept: true } } });
  await saveProgramRun({ ...run, direction: "back", reason: "The copy failed", steps: run.steps.map(step => step.name === "switch"
    ? { ...step, state: "undoing", reason: "Waiting for the old machine" } : step) }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "given", progress: { steps: [
    { label: "Check installs", state: "done" }, { label: "Switch", state: "failed", detail: "Waiting for the old machine" }, { label: "Done", state: "waiting" },
  ] } });
  await saveProgramRun({ ...run, direction: "back", reason: "The copy failed", end: "went-back", summary: { stoppedAtStep: "check-installs", awayMilliseconds: 4_000 },
    steps: run.steps.map(step => ({ ...step, state: step.state === "waiting" ? "waiting" : "undone" })) }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "given", progress: { end: "stayed", reason: "The copy failed",
    summary: { stoppedAtStep: "Check installs", awayMilliseconds: 4_000 }, steps: [
    { label: "Check installs", state: "undone" }, { label: "Switch", state: "undone" }, { label: "Done", state: "waiting" },
  ] } });
  await saveProgramRun({ ...run, startedAt: at(-30) }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "journal", role: "host" }, "a newer journal replaces the old plan");
  await saveProgramRun({ ...run, direction: "back", reason: "The copy failed", end: "went-back" }, machine.environment);
  await rm(join(machine.folder, HOST_MOVE_FILE_NAME));
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "journal", role: "host", progress: { end: "stayed", reason: "The copy failed" } });
});

void test("an unreadable move journal is reported", async (context) => {
  const machine = await host(context);
  await machine.offer(waiting);
  await machine.pull(movePlanDigest(plan));
  const journalPath = resolveProgramRunPath(ROLE_MOVE_RUN, machine.environment);
  await mkdir(dirname(journalPath), { recursive: true, mode: 0o700 });
  await writeFile(journalPath, "{", { mode: 0o600 });
  assert.deepEqual(await machine.look(), { status: 503, body: { error: "The move journal can't be read" } });
});

void test("a gateway move never waits for a new host", async (context) => {
  const machine = await host(context);
  const gatewayPlan: MovePlan = { ...plan, role: "gateways" };
  await machine.offer({ plan: gatewayPlan, seenAt: at(-5) });
  await machine.pull(movePlanDigest(gatewayPlan));
  await saveProgramRun({ version: 1, run: ROLE_MOVE_RUN, id: "gateways-1", startedAt: at(-120), direction: "forward", reason: null, end: null,
    steps: [{ name: "switch", state: "begun", at: at(-5), reason: null }] }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "given", progress: { switchBegun: false } });
});

void test("the new host shows the recorded move while its journal arrives", async (context) => {
  const machine = await host(context);
  const entry = { role: "host", number: 4, previousMachine: "node-one", machine: "node-two", at: at(-60), by: OPERATOR, how: "button", outcome: "started" };
  await writeFile(machine.recordPath, JSON.stringify({ version: 1, entries: [entry] }), { mode: 0o600 });
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "handoff", from: "node-one", to: "node-two", at: at(-60), pending: true });
  await writeFile(machine.recordPath, JSON.stringify({ version: 1, entries: [{ ...entry, outcome: "done" }] }), { mode: 0o600 });
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "handoff", pending: false, progress: { end: "moved" } });
  const run: ProgramRun = { version: 1, run: ROLE_MOVE_RUN, id: "host-4", startedAt: at(-120), direction: "forward", reason: null, end: "completed",
    steps: [{ name: "wait-for-yes", state: "finished", at: at(-59), reason: null }, { name: "done", state: "finished", at: at(-5), reason: null }] };
  await saveProgramRun({ ...run, id: "host-3" }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "handoff", pending: false, progress: { end: "moved" } });
  await saveProgramRun({ ...run, steps: run.steps.map(step => ({ ...step, at: at(-100) })) }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "handoff", pending: false, progress: { end: "moved", steps: [] } }, "a reused move number does not make an older journal current");
  await saveProgramRun({ ...run, recordAt: at(-90) }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "handoff", pending: false, progress: { end: "moved", steps: [] } }, "a different record timestamp does not match");
  await saveProgramRun({ ...run, recordAt: at(-60), steps: run.steps.map(step => ({ ...step, at: at(-100) })) }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "handoff", pending: false, progress: { end: "moved" } });
  await saveProgramRun(run, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "handoff", pending: false, progress: { end: "moved" } });
  await machine.offer(waiting);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "given", at: at(-60), progress: { end: "moved" } });
  await saveProgramRun({ ...run, recordAt: at(-90), reason: "An older move", end: "went-back" }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "given", at: at(-60), progress: { end: "moved", steps: [] } });
  await rm(join(machine.folder, HOST_MOVE_FILE_NAME));
  await writeFile(machine.recordPath, JSON.stringify({ version: 1, entries: [{ ...entry, outcome: "went-back" }] }), { mode: 0o600 });
  await saveProgramRun({ ...run, direction: "back", end: "went-back", reason: "The copy failed" }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "handoff", pending: false, progress: { end: "stayed", reason: "The copy failed" } });
});

void test("a move that went back before its record stays visible until another plan", async (context) => {
  const machine = await host(context);
  const run: ProgramRun = { version: 1, run: ROLE_MOVE_RUN, id: "host-1", startedAt: at(-120), direction: "forward", reason: null, end: null,
    steps: [{ name: "wait-for-yes", state: "begun", at: at(-61), reason: null }, { name: "open", state: "waiting", at: null, reason: null }] };
  await saveProgramRun(run, machine.environment);
  await machine.offer(waiting);
  assert.equal((await machine.pull(movePlanDigest(plan))).status, 200);
  await saveMoveView({ plan, at: at(0), runId: "host-1" }, machine.environment);
  await rm(join(machine.folder, HOST_MOVE_FILE_NAME));
  const journalPath = resolveProgramRunPath(ROLE_MOVE_RUN, machine.environment);
  await utimes(journalPath, new Date(at(-5)), new Date(at(-5)));
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "journal", programSilent: false });
  await rm(join(machine.folder, HOST_MOVE_YES_FILE_NAME));
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "journal", programSilent: false });
  await utimes(journalPath, new Date(at(-60)), new Date(at(-60)));
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "journal", programSilent: true });
  await saveMoveView({ plan, at: at(0), runId: "host-1", accepted: true }, machine.environment);
  await saveProgramRun({ ...run, direction: "back", end: "went-back", reason: "The check failed", steps: [
    { name: "wait-for-yes", state: "undone", at: at(1), reason: null }, { name: "open", state: "waiting", at: null, reason: null },
  ] }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "given", plan, progress: { end: "stayed", reason: "The check failed" } });
  await writeFile(join(machine.folder, HOST_MOVE_VIEW_FILE_NAME), "{");
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "journal", progress: { end: "stayed", reason: "The check failed" } });
  const next = { ...plan, madeAt: at(-1) };
  await saveProgramRun({ ...run, id: "host-2", startedAt: at(-2) }, machine.environment);
  await machine.offer({ plan: next, seenAt: at(0) });
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "ready", plan: next });
});

void test("a finished host record remains a result after its journal is removed", async context => {
  const machine = await host(context);
  const entry = { role: "host", number: 4, previousMachine: "node-one", machine: "node-two", at: at(-60), by: OPERATOR, how: "button" };
  for (const [outcome, end] of [["done", "moved"], ["went-back", "stayed"]] as const) {
    await writeFile(machine.recordPath, JSON.stringify({ version: 1, entries: [{ ...entry, outcome }] }), { mode: 0o600 });
    assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "handoff", pending: false, progress: { end } });
    assert.equal(moveYesRefusalSchema.parse((await machine.pull(movePlanDigest(plan))).body).refused, "changed");
  }
});

void test("a later gateway journal is not hidden by an older host record", async context => {
  const machine = await host(context);
  await writeFile(machine.recordPath, JSON.stringify({ version: 1, entries: [{ role: "host", number: 4, previousMachine: "node-one", machine: "node-two",
    at: at(-120), by: OPERATOR, how: "button", outcome: "done" }] }), { mode: 0o600 });
  await saveProgramRun({ version: 1, run: ROLE_MOVE_RUN, id: "gateways-1", startedAt: at(-60), direction: "back", reason: "The check failed", end: "went-back",
    steps: [{ name: "check-host-installs", state: "undone", at: at(-59), reason: "The check failed" }] }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "journal", role: "gateways", progress: { end: "stayed", reason: "The check failed" } });
});

void test("a newer host journal is not hidden by an older host record", async context => {
  const machine = await host(context);
  await writeFile(machine.recordPath, JSON.stringify({ version: 1, entries: [{ role: "host", number: 1, previousMachine: "node-one", machine: "node-two",
    at: at(-120), by: OPERATOR, how: "button", outcome: "done" }] }), { mode: 0o600 });
  await saveProgramRun({ version: 1, run: ROLE_MOVE_RUN, id: "host-2", startedAt: at(-60), direction: "back", reason: "Preparation failed", end: "went-back",
    steps: [{ name: "check-host-installs", state: "undone", at: at(-59), reason: "Preparation failed" }] }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "journal", role: "host", progress: { end: "stayed", reason: "Preparation failed" } });
  await machine.offer({ plan: { ...plan, madeAt: at(-180) }, seenAt: at(-5) });
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "journal", role: "host", progress: { end: "stayed", reason: "Preparation failed" } });
});

void test("a newer host record wins over a retained view after a move back", async context => {
  const machine = await host(context);
  await saveMoveView({ plan: { ...plan, madeAt: at(-100) }, at: at(-90), runId: "host-1", accepted: true }, machine.environment);
  await saveProgramRun({ version: 1, run: ROLE_MOVE_RUN, id: "host-1", startedAt: at(-120), recordAt: at(-90), direction: "forward", reason: null, end: "completed",
    steps: [{ name: "switch", state: "finished", at: at(-80), reason: null }] }, machine.environment);
  for (const returnedAt of [at(-10), at(-90)]) {
    await writeFile(machine.recordPath, JSON.stringify({ version: 1, entries: [
      { role: "host", number: 1, previousMachine: "node-one", machine: "node-two", at: at(-90), by: OPERATOR, how: "button", outcome: "done" },
      { role: "host", number: 2, previousMachine: "node-two", machine: "node-one", at: returnedAt, by: OPERATOR, how: "button", outcome: "done" },
    ] }), { mode: 0o600 });
    assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "handoff", from: "node-two", to: "node-one", progress: { end: "moved" } });
  }
});

void test("an unreadable retained view does not hide a readable journal or host record", async context => {
  const diagnostics: string[] = [];
  const machine = await host(context, { report: line => diagnostics.push(line) });
  await saveProgramRun({ version: 1, run: ROLE_MOVE_RUN, id: "host-1", startedAt: at(-120), direction: "back", reason: "Stopped", end: "went-back",
    steps: [{ name: "check-host-installs", state: "undone", at: at(-59), reason: "Stopped" }] }, machine.environment);
  await writeFile(join(machine.folder, HOST_MOVE_VIEW_FILE_NAME), "{", { mode: 0o600 });
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "journal", progress: { end: "stayed", reason: "Stopped" } });
  assert.ok(diagnostics.length > 0);
  await rm(resolveProgramRunPath(ROLE_MOVE_RUN, machine.environment));
  assert.deepEqual(await machine.look(), { status: 503, body: { error: "The move details can't be read" } });
  await writeFile(machine.recordPath, JSON.stringify({ version: 1, entries: [{ role: "host", number: 1, previousMachine: "node-one", machine: "node-two",
    at: at(-60), by: OPERATOR, how: "button", outcome: "done" }] }), { mode: 0o600 });
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "handoff", progress: { end: "moved" } });
});

void test("a journal without a plan reports its own heartbeat", async context => {
  const machine = await host(context);
  await saveProgramRun({ version: 1, run: ROLE_MOVE_RUN, id: "host-1", startedAt: at(-120), direction: "forward", reason: null, end: null,
    steps: [{ name: "check-host-installs", state: "begun", at: at(-119), reason: null }] }, machine.environment);
  const path = resolveProgramRunPath(ROLE_MOVE_RUN, machine.environment);
  await utimes(path, new Date(at(-5)), new Date(at(-5)));
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "journal", programSilent: false, yesAccepted: false });
  assert.equal(moveYesRefusalSchema.parse((await machine.pull(movePlanDigest(plan))).body).refused, "changed");
  await saveProgramRun({ version: 1, run: ROLE_MOVE_RUN, id: "host-1", startedAt: at(-120), direction: "forward", reason: null, end: null,
    steps: [{ name: "wait-for-yes", state: "finished", at: at(-5), reason: null }] }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "journal", yesAccepted: true });
  assert.equal(moveYesRefusalSchema.parse((await machine.pull(movePlanDigest(plan))).body).refused, "already-given");
  await utimes(path, new Date(at(-60)), new Date(at(-60)));
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "journal", programSilent: true });
});

void test("a move that goes back before the yes shows its reason without a plan", async context => {
  const machine = await host(context);
  await saveProgramRun({ version: 1, run: ROLE_MOVE_RUN, id: "host-1", startedAt: at(-60), direction: "back", reason: "The host check failed", end: "went-back",
    steps: [{ name: "check-host-installs", state: "undone", at: at(-59), reason: "The host check failed" },
      { name: "wait-for-yes", state: "waiting", at: null, reason: null }] }, machine.environment);
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "journal", role: "host", progress: { end: "stayed", reason: "The host check failed" } });
  assert.equal(moveYesRefusalSchema.parse((await machine.pull(movePlanDigest(plan))).body).refused, "changed");
});

void test("a damaged host record does not hide readable move progress", async context => {
  const machine = await host(context);
  await machine.offer(waiting);
  await machine.pull(movePlanDigest(plan));
  await saveProgramRun({ version: 1, run: ROLE_MOVE_RUN, id: "host-1", startedAt: at(-120), direction: "forward", reason: null, end: null,
    steps: [{ name: "switch", state: "begun", at: at(-5), reason: null }] }, machine.environment);
  await writeFile(machine.recordPath, "{", { mode: 0o600 });
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "given", recordUnreadable: true, progress: { switchBegun: true } });
});

void test("move progress bounds step labels and details", async context => {
  const machine = await host(context);
  await machine.offer(waiting);
  await machine.pull(movePlanDigest(plan));
  const longName = "x".repeat(201);
  const longReason = "r".repeat(201);
  await saveProgramRun({ version: 1, run: ROLE_MOVE_RUN, id: "host-1", startedAt: at(-120), direction: "forward", reason: longReason, end: null, summary: { stoppedAtStep: longName },
    steps: [{ name: longName, state: "begun", at: at(-5), reason: longReason }] }, machine.environment);
  const view = moveViewSchema.parse((await machine.look()).body);
  assert.equal(view.kind === "given" ? view.progress?.steps[0]?.label.length : undefined, 200);
  assert.equal(view.kind === "given" ? view.progress?.steps[0]?.detail?.length : undefined, 200);
  assert.equal(view.kind === "given" ? view.progress?.reason?.length : undefined, 200);
  assert.equal(view.kind === "given" ? view.progress?.summary?.stoppedAtStep?.length : undefined, 200);
  assert.equal(moveViewSchema.safeParse({ kind: "journal", role: "host", progress: { switchBegun: false, end: "stayed", steps: [], reason: longReason } }).success, false);
  assert.equal(moveViewSchema.safeParse({ kind: "journal", role: "host", progress: { switchBegun: false, end: "stayed", steps: [], summary: { stoppedAtStep: longName } } }).success, false);
  assert.equal(moveViewSchema.safeParse({ kind: "given", plan, at: at(0), programSilent: false, progress: { switchBegun: false, end: null,
    steps: [{ label: longName, state: "now", detail: longReason }] } }).success, false);
});

void test("a yes from the page leaves the retained view to the move program", async context => {
  const machine = await host(context);
  await machine.offer(waiting);
  await saveProgramRun({ version: 1, run: ROLE_MOVE_RUN, id: "host-1", startedAt: at(-120), direction: "forward", reason: null, end: null,
    steps: [{ name: "wait-for-yes", state: "begun", at: at(-61), reason: null }] }, machine.environment);
  assert.equal((await machine.pull(movePlanDigest(plan))).status, 200);
  assert.ok(await readMoveYes(machine.environment));
  assert.equal(await readSavedMoveView(machine.environment), undefined);
});

void test("a refused button yes cannot stand in for a later terminal yes", async context => {
  const machine = await host(context);
  await saveMoveView({ plan, at: at(-40), runId: "host-1" }, machine.environment);
  for (const recordAt of [undefined, at(-20), at(-40)]) {
    await saveProgramRun({ version: 1, run: ROLE_MOVE_RUN, id: "host-1", startedAt: at(-120), direction: "back", reason: "The copy failed", end: "went-back",
      ...(recordAt === undefined ? {} : { recordAt }), steps: [{ name: "wait-for-yes", state: "undone", at: at(-10), reason: null }] }, machine.environment);
    assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "journal", role: "host", progress: { end: "stayed" } });
  }
  await saveMoveView({ plan, at: at(-40), runId: "host-1", accepted: true }, machine.environment);
  await saveProgramRun({ version: 1, run: ROLE_MOVE_RUN, id: "host-1", startedAt: at(-120), direction: "back", reason: "The copy failed", end: "went-back",
    recordAt: at(-20), steps: [{ name: "wait-for-yes", state: "undone", at: at(-10), reason: null }] }, machine.environment);
  await writeFile(machine.recordPath, JSON.stringify({ version: 1, entries: [{ role: "host", number: 1, previousMachine: "node-one", machine: "node-two",
    at: at(-40), by: OPERATOR, how: "button", outcome: "done" }] }), { mode: 0o600 });
  assert.partialDeepStrictEqual(moveViewSchema.parse((await machine.look()).body), { kind: "handoff", progress: { end: "moved", steps: [] } });
});
