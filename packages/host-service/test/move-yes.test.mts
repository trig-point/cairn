import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveFleetStateLockPaths, resolveFleetStatePath, resolveMachineReportsPath } from "@cairn/contract/config";
import { recordMoveOutcome, recordOpenMove } from "@cairn/contract/host-record";
import { movePlanDigest, readHostMove, readMoveQuestion, readMoveYes, readSavedMoveView, saveMoveAnswer, saveMoveView, saveMoveYes, saveHostGatewaySteps, writeHostMove } from "@cairn/contract/host-move";
import type { MovePlan } from "@cairn/contract/host-move-view";
import { ROLE_MOVE_RUN, saveProgramRun } from "@cairn/contract/program-run";
import { continueProgramRun, type ProgramStep } from "../src/program-run.ts";
import type { MovePreparationStep } from "../src/move-record.ts";
import { agreedEntry, hostYesPort, waitForYesStep, type ShownPlan, type YesPort } from "../src/move-yes.ts";
import { SERVER_LOCK_COMMAND } from "../src/reported-machines.ts";
import { tryTakeRunLock } from "../src/run-lock.ts";

type Plan = Readonly<{ madeAt: string; copyCheckedAt: string; to: string; busy: number }>;
type Yes = Readonly<{ digest: string; at: string }>;
const START = Date.parse("2027-01-15T18:30:00.000Z");
const MINUTE = 60_000;
const iso = (time: number) => new Date(time).toISOString();
const digest = ({ madeAt, copyCheckedAt, to }: Plan) => JSON.stringify([madeAt, copyCheckedAt, to]);

type State = { now: number; to: string; busy: number; refusal: string | undefined; shown: ShownPlan<Plan> | undefined; yes: Yes | undefined; saved: ShownPlan<Plan>[]; lines: string[] };
type Host = Readonly<{ state: State; sayYes: () => void; step: MovePreparationStep }>;

/** One host with its files; time passes only in the step's own waits. `each` runs at every look and may act as the operator. */
function host(each: (made: Host, seconds: number) => void, before: Partial<{ shown: ShownPlan<Plan>; yes: Yes }> = {}, overrides: Partial<YesPort<Plan, Yes>> = {}) {
  const state: State = { now: START, to: "new", busy: 0, refusal: undefined, shown: before.shown, yes: before.yes, saved: [], lines: [] };
  const port: YesPort<Plan, Yes> = {
    draft: (madeAt) => state.refusal === undefined ? Promise.resolve({ madeAt, copyCheckedAt: madeAt, to: state.to, busy: state.busy }) : Promise.reject(new Error(state.refusal)),
    keep: (shown, current) => shown.to === current.to ? { ...shown, busy: current.busy } : undefined,
    digest,
    readShown: () => Promise.resolve(state.shown),
    saveShown: (shown) => { state.shown = shown; state.saved.push(shown); return Promise.resolve(); },
    readYes: () => Promise.resolve(state.yes),
    removeYes: () => { state.yes = undefined; return Promise.resolve(); },
    removeShown: () => { state.shown = undefined; return Promise.resolve(); },
    ...overrides,
  };
  const made: Host = { state, sayYes: () => { state.yes = { digest: digest(state.shown!.plan), at: iso(state.now) }; },
    step: waitForYesStep(port, (line) => state.lines.push(line), { now: () => state.now, wait: (milliseconds) => {
      state.now += milliseconds;
      assert.ok(state.now < START + 60 * MINUTE, "waited an hour");
      each(made, (state.now - START) / 1_000);
      return Promise.resolve();
    } }) };
  return made;
}

void test("a fresh yes for the shown plan ends the waiting and stays, with the plan, until the undo removes both", async () => {
  const { step, state } = host(({ sayYes }, seconds) => { if (seconds === 5) sayYes(); });
  assert.equal(await step.isDone(), false);
  await step.run();
  assert.equal(await step.isDone(), true);
  assert.equal(state.now, START + 5_000);
  assert.ok(state.yes !== undefined && state.shown !== undefined);
  await step.undo();
  assert.deepEqual([state.yes, state.shown], [undefined, undefined]);
});

void test("a retained view write failure does not undo an accepted yes", async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-yes-view-failure-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const { step, state } = host(({ sayYes }, seconds) => { if (seconds === 5) sayYes(); }, {}, {
    saveAcceptedView: () => Promise.reject(new Error("view write failed")),
  });
  await saveProgramRun({ version: 1, run: ROLE_MOVE_RUN, id: "host-1", startedAt: iso(START), direction: "forward", end: null, reason: null,
    steps: [{ name: "wait-for-yes", state: "waiting", at: null, reason: null }] }, environment);
  const programStep: ProgramStep = { ...step, run: () => step.run() };
  assert.equal(await continueProgramRun({ run: ROLE_MOVE_RUN, steps: [programStep], environment }), "completed");
  assert.equal(await step.isDone(), true);
  assert.ok(state.yes);
  assert.ok(state.lines.some(line => line.includes("view write failed")));
});

void test("a go-back requested during the final approval check prevents accepting the yes", async () => {
  const plan = { madeAt: iso(START), copyCheckedAt: iso(START), to: "new", busy: 0 };
  let requested = false;
  const step = waitForYesStep({
    draft: () => { requested = true; return Promise.resolve(plan); },
    keep: () => plan, digest,
    readShown: () => Promise.resolve({ plan, seenAt: iso(START) }),
    saveShown: () => Promise.resolve(),
    readYes: () => Promise.resolve({ digest: digest(plan), at: iso(START) }),
    removeYes: () => Promise.resolve(), removeShown: () => Promise.resolve(),
  }, () => undefined, { now: () => START, wait: () => Promise.reject(new Error("unexpected wait")) });
  await assert.rejects(step.run(() => requested ? Promise.reject(new Error("go-back requested")) : Promise.resolve()), /go-back requested/u);
  assert.equal(await step.isDone(), false);
});

void test("a check every 10 seconds renews only seenAt and what a yes isn't bound to, and a new plan comes with a change or before the 10 minutes are over", async () => {
  const { step, state } = host(({ state: now, sayYes }, seconds) => {
    if (seconds === 15) now.busy = 3;
    if (seconds === 9 * 60 + 25) now.to = "other";
    if (seconds === 10 * 60) sayYes();
  });
  await step.run();
  const plans = [...new Map(state.saved.map((shown) => [digest(shown.plan), shown.plan])).values()];
  assert.deepEqual(plans.map(({ madeAt, copyCheckedAt, to }) => [madeAt, copyCheckedAt, to]), [
    [iso(START), iso(START), "new"],
    [iso(START + 550_000), iso(START + 550_000), "new"],
    [iso(START + 570_000), iso(START + 570_000), "other"],
  ]);
  const seen = state.saved.map(({ seenAt }) => Date.parse(seenAt) - START);
  assert.deepEqual(seen.slice(0, 5), [0, 0, 10_000, 20_000, 30_000]);
  assert.equal(state.saved.find(({ seenAt }) => seenAt === iso(START + 20_000))?.plan.busy, 3);
});

void test("a yes that is too old, from the future, for another plan, or refused by the last check is removed, and a new plan says why", async () => {
  const plan: Plan = { madeAt: iso(START - 5 * MINUTE), copyCheckedAt: iso(START - 5 * MINUTE), to: "new", busy: 0 };
  const shown = { plan, seenAt: iso(START - 5 * MINUTE) };
  const old = { ...plan, madeAt: iso(START - 11 * MINUTE) };
  const rows: ReadonlyArray<Readonly<{ name: string; yes: Yes; shown?: ShownPlan<Plan>; refusal?: string; to?: string; reason: string; seen?: string }>> = [
    { name: "saved right before a crash, found 11 minutes later", shown: { plan: old, seenAt: old.madeAt }, yes: { digest: digest(old), at: old.madeAt }, reason: "The yes is more than 10 minutes old." },
    { name: "from the future", yes: { digest: digest(plan), at: iso(START + MINUTE) }, reason: "The yes is more than 10 minutes old." },
    { name: "for another plan", yes: { digest: "other", at: iso(START) }, reason: "The plan changed." },
    { name: "the plan changed after it", yes: { digest: digest(plan), at: iso(START) }, to: "other", reason: "The plan changed." },
    { name: "the role may not move", yes: { digest: digest(plan), at: iso(START) }, refusal: "A member knows a newer host.", reason: "A member knows a newer host.", seen: shown.seenAt },
  ];
  for (const row of rows) {
    let after: ShownPlan<Plan> | undefined;
    const { step, state } = host(({ state: now, sayYes }) => {
      if (after === undefined) { after = now.shown; assert.equal(now.yes, undefined, row.name); now.refusal = undefined; }
      else sayYes();
    }, { shown: row.shown ?? shown, yes: row.yes });
    state.refusal = row.refusal;
    if (row.to !== undefined) state.to = row.to;
    await step.run();
    assert.equal(after?.lastRefusal, row.reason, row.name);
    assert.equal(after.plan.madeAt, iso(START), row.name);
    assert.equal(after.seenAt, row.seen ?? iso(START), row.name);
    assert.deepEqual(state.lines, [`yes refused: ${row.reason}`], row.name);
  }
});

void test("a plan that can't be checked is not seen again, and a role that may not move gets no first plan", async () => {
  const waiting = host(({ state: now, sayYes }, seconds) => {
    if (seconds === 5) now.refusal = "The new machine is not connected.";
    if (seconds === 35) {
      assert.equal(now.shown?.seenAt, iso(START));
      assert.deepEqual(now.shown.checkFailed, { reason: "The new machine is not connected.", at: iso(START + 30_000) });
      now.refusal = undefined;
    }
    if (seconds === 45) {
      assert.equal(now.shown?.seenAt, iso(START + 40_000));
      assert.equal(now.shown.checkFailed, undefined);
      sayYes();
    }
  });
  await waiting.step.run();
  assert.deepEqual(waiting.state.lines, Array.from({ length: 3 }, () => "plan not checked: The new machine is not connected."));
  const refused = host(() => assert.fail("waited"));
  refused.state.refusal = "A member knows a newer host.";
  await assert.rejects(refused.step.run(), { message: "A member knows a newer host." });
  assert.equal(refused.state.shown, undefined);
});

const REAL_PLAN: Omit<MovePlan, "madeAt" | "copyCheckedAt" | "notReported"> = {
  role: "gateways", from: { nodeId: "old", name: "Old" }, to: { nodeId: "new", name: "New" }, moves: ["The model gateways"],
  away: { minutes: 5, measuredAt: iso(START) }, modelCalls: "stop", leftovers: [], wayBack: "The old machine starts again.", waitsForWindowsSignIn: false,
  agents: [{ name: "lane", machine: "old", kind: "lane", ends: true, busy: false, unsavedFiles: 0 }],
};

/** What the registry knows about names: the operator's own name goes before the machine's. */
const NAMES = new Map([["old", { machineName: "old-pc", operatorMachineName: "Old" }], ["third", { machineName: "third-pc" }],
  ["twin-one", { machineName: "twin" }], ["twin-two", { machineName: "twin" }]]);

/** The step on the host's real files; `each` runs at every look and gets the changes the next plan shows. */
async function realHost(context: TestContext, each: (seconds: number, change: { plan: Partial<MovePlan> }, environment: { HOME: string }) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-move-yes-")));
  const environment = { HOME: root };
  const change: { plan: Partial<MovePlan> } = { plan: {} };
  let now = START;
  const statePath = resolveFleetStatePath(undefined, environment);
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  await saveProgramRun({ version: 1, run: ROLE_MOVE_RUN, id: "gateways-1", startedAt: iso(START), direction: "forward", end: null, reason: null,
    steps: [{ name: "wait-for-yes", state: "begun", at: iso(START), reason: null }] }, environment);
  const server = await tryTakeRunLock(resolveFleetStateLockPaths(statePath).runLockPath, SERVER_LOCK_COMMAND);
  assert.ok(server.kind === "held");
  context.after(() => { server.lock.release(); return rm(root, { recursive: true, force: true }); });
  /** What the host's server keeps: who is admitted, and who has reported since its start, with the gateways' number it knows. */
  const saveMachines = async (machines: Readonly<Record<string, boolean | number>>) => {
    const rows = Object.entries(machines).map(([nodeId, reported], index) => ({ nodeId, credentialGeneration: 1, reported, secretHash: String(index).repeat(64) }));
    await writeFile(statePath, JSON.stringify({ version: 1, generation: 1, revokedHashes: [], admitted: rows.map(({ nodeId, credentialGeneration, secretHash }) => ({ nodeId, credentialGeneration, secretHash, ...NAMES.get(nodeId) })) }), { mode: 0o600 });
    await writeFile(resolveMachineReportsPath(statePath), JSON.stringify({ machines: rows.filter(({ reported }) => reported !== false).map(({ nodeId, credentialGeneration, reported }) => ({ nodeId, credentialGeneration, build: "build",
      reportedStart: server.lock.acquisitionId, ...typeof reported === "number" ? { roles: [{ role: "gateways", number: reported, machine: "third" }] } : {} })) }), { mode: 0o600 });
  };
  await saveMachines({ old: true, new: true });
  const port = hostYesPort({ environment, statePath,
    draft: (madeAt) => Promise.resolve({ ...REAL_PLAN, away: { minutes: 5, measuredAt: madeAt }, ...change.plan, madeAt, copyCheckedAt: madeAt }) });
  const step = waitForYesStep(port, () => undefined, { now: () => now, wait: async (milliseconds) => {
    now += milliseconds;
    assert.ok(now < START + 60 * MINUTE, "waited an hour");
    await each((now - START) / 1_000, change, environment);
  } });
  const sayYes = async () => { await saveMoveYes({ digest: movePlanDigest((await readHostMove(environment))!.plan), by: "operator", how: "button", at: iso(now) }, environment); };
  const agreed = (number: number, later = 0) => agreedEntry(number, { statePath, environment, now: () => now + later });
  return { step, environment, sayYes, saveMachines, agreed, stopServer: () => { server.lock.release(); } };
}

void test("on the host's files, busy agents and new measuring times keep the plan, anything else makes a new one, and the entry comes from the plan and its yes", async (context) => {
  const digests: string[] = [];
  const { step, environment, agreed, sayYes } = await realHost(context, async (seconds, change, files) => {
    const { plan } = (await readHostMove(files))!;
    if (seconds === 5) change.plan = { agents: [{ ...REAL_PLAN.agents[0]!, busy: true, unsavedFiles: 4 }] };
    if (seconds === 15) change.plan = { ...change.plan, leftovers: ["An old copy"] };
    if ([5, 15, 25].includes(seconds)) digests.push(movePlanDigest(plan));
    if (seconds === 15) assert.deepEqual([plan.agents[0]?.busy, plan.madeAt, plan.away.measuredAt], [true, iso(START), iso(START)]);
    if (seconds === 25) { assert.equal(plan.madeAt, iso(START + 20_000)); await sayYes(); }
  });
  await assert.rejects(agreed(7), { message: "There is no yes for this plan." });
  await step.run();
  assert.equal(digests[0], digests[1]);
  assert.notEqual(digests[1], digests[2]);
  assert.deepEqual(await agreed(7), { role: "gateways", number: 7, machine: "new", previousMachine: "old", at: iso(START + 25_000), by: "operator", how: "button" });
  await step.undo();
  assert.deepEqual([await readHostMove(environment), await readMoveYes(environment)], [undefined, undefined]);
  await step.undo();
});

void test("on the host's files, a yes for a plan that is no longer shown makes no entry", async (context) => {
  const { step, environment, agreed, sayYes } = await realHost(context, async (seconds) => { if (seconds === 5) await sayYes(); });
  await step.run();
  await saveMoveYes({ digest: "0".repeat(64), by: "operator", how: "button", at: iso(START) }, environment);
  await assert.rejects(agreed(7), { message: "There is no yes for this plan." });
});

void test("a refused button yes removes its retained view before a terminal yes and rollback", async (context) => {
  const { step, environment } = await realHost(context, async (seconds, _change, files) => {
    if (seconds === 5) {
      const shown = (await readHostMove(files))!;
      await saveMoveView({ plan: shown.plan, at: iso(START + 5_000), runId: "gateways-1" }, files);
      await saveMoveYes({ digest: "0".repeat(64), by: "operator", how: "button", at: iso(START + 5_000) }, files);
    }
    if (seconds === 6) {
      assert.equal(await readSavedMoveView(files), undefined);
      const shown = (await readHostMove(files))!;
      await saveMoveYes({ digest: movePlanDigest(shown.plan), by: "operator", how: "terminal", at: iso(START + 6_000) }, files);
    }
  });
  await step.run();
  const plan = (await readHostMove(environment))!.plan;
  await step.undo();
  assert.partialDeepStrictEqual(await readSavedMoveView(environment), { plan, at: iso(START + 6_000), runId: "gateways-1", accepted: true });
});

void test("accepted button and terminal yes retain their own plan through rollback", async (context) => {
  for (const how of ["button", "terminal"] as const) {
    const { step, environment } = await realHost(context, async (seconds, _change, files) => {
      if (seconds === 1) assert.equal(await readSavedMoveView(files), undefined);
      if (seconds === 5) {
        const shown = (await readHostMove(files))!;
        await saveMoveYes({ digest: movePlanDigest(shown.plan), by: "operator", how, at: iso(START + 5_000) }, files);
      }
    });
    const oldPlan = { ...REAL_PLAN, madeAt: iso(START - MINUTE), copyCheckedAt: iso(START - MINUTE), notReported: [] };
    await saveMoveView({ plan: oldPlan, at: iso(START - MINUTE), runId: "gateways-1" }, environment);
    await saveProgramRun({ version: 1, run: ROLE_MOVE_RUN, id: "gateways-1", startedAt: iso(START), direction: "forward", end: null, reason: null,
      steps: [{ name: "wait-for-yes", state: "begun", at: iso(START), reason: null }] }, environment);
    await step.run();
    const plan = (await readHostMove(environment))!.plan;
    assert.partialDeepStrictEqual(await readSavedMoveView(environment), { plan, at: iso(START + 5_000), runId: "gateways-1", accepted: true });
    await step.undo();
    assert.partialDeepStrictEqual(await readSavedMoveView(environment), { plan, at: iso(START + 5_000), runId: "gateways-1", accepted: true });
  }
});

void test("a previous result stays when the next plan cannot be made", async (context) => {
  const { step, environment, stopServer } = await realHost(context, () => Promise.resolve());
  const plan = { ...REAL_PLAN, madeAt: iso(START - MINUTE), copyCheckedAt: iso(START - MINUTE), notReported: [] };
  await saveMoveView({ plan, at: iso(START - MINUTE), runId: "gateways-1", accepted: true }, environment);
  stopServer();
  await assert.rejects(step.run(), { message: "Cairn's server isn't running on the host, or couldn't save its start. Restart it." });
  assert.partialDeepStrictEqual(await readSavedMoveView(environment), { plan, at: iso(START - MINUTE), accepted: true });
});

void test("a previous run's retained view survives re-entry while the next yes is pending", async context => {
  const { step, environment, sayYes } = await realHost(context, async seconds => {
    if (seconds === 1) assert.equal((await readSavedMoveView(environment))?.runId, "gateways-0");
    if (seconds === 5) await sayYes();
  });
  const plan = { ...REAL_PLAN, madeAt: iso(START - MINUTE), copyCheckedAt: iso(START - MINUTE), notReported: [] };
  await saveMoveView({ plan, at: iso(START - MINUTE), runId: "gateways-0", accepted: true }, environment);
  await step.run();
  assert.equal((await readSavedMoveView(environment))?.runId, "gateways-1");
});

void test("no plan and no yes counts while a machine knows a newer number, or while the new machine has not reported since the host's start", async (context) => {
  const good = { old: true, new: true, third: true };
  const rows = [
    { machines: { ...good, third: 4 }, refusal: "third knows third for gateways (number 4); this host's record has no entry." },
    { machines: { ...good, new: false }, refusal: "New hasn't reported since Cairn started on the host. Check its connection." },
    { machines: { old: true, third: true }, refusal: "New isn't one of this host's machines. Add it first." },
  ];
  for (const { machines, refusal } of rows) {
    const { step, environment, agreed, sayYes, saveMachines } = await realHost(context, async (seconds) => {
      if (seconds === 5) { await saveMachines(machines); await sayYes(); }
      if (seconds === 6) {
        assert.equal((await readHostMove(environment))?.lastRefusal, refusal);
        assert.equal(await readMoveYes(environment), undefined);
        await saveMachines(good);
      }
      if (seconds === 20) await sayYes();
    });
    await saveMachines(machines);
    await assert.rejects(step.run(), { message: refusal });
    assert.equal(await readHostMove(environment), undefined);
    await saveMachines(good);
    await step.run();
    assert.equal((await agreed(5)).at, iso(START + 20_000));
  }
  const { step, stopServer } = await realHost(context, () => Promise.resolve());
  stopServer();
  await assert.rejects(step.run(), { message: "Cairn's server isn't running on the host, or couldn't save its start. Restart it." });
});

void test("another machine that has not reported is named in the plan and blocks nothing, and a yes counts only for the list it was given for", async (context) => {
  const named: (readonly string[])[] = [];
  const { step, environment, agreed, sayYes, saveMachines } = await realHost(context, async (seconds) => {
    const shown = (await readHostMove(environment))!;
    if (seconds === 5) { await saveMachines({ old: false, new: true, third: true, fourth: true }); await sayYes(); }
    if (seconds === 6) assert.equal(shown.lastRefusal, "The plan changed.");
    if ([5, 6].includes(seconds)) named.push(shown.plan.notReported.map(({ name }) => name));
    if (seconds === 20) await sayYes();
  });
  await saveMachines({ old: false, new: true, third: false, fourth: false });
  await step.run();
  assert.deepEqual(named, [["Old", "fourth", "third-pc"], ["Old"]]);
  assert.equal((await agreed(5)).at, iso(START + 20_000));
});

void test("a refused yes keeps its reason through later good checks, until the next yes is judged", async () => {
  const seen: (string | undefined)[] = [];
  const { step } = host(({ state, sayYes }, seconds) => {
    if (seconds === 5) { state.refusal = "New is away."; sayYes(); }
    if (seconds === 6) { seen.push(state.shown?.lastRefusal); state.refusal = undefined; }
    if (seconds === 25) { seen.push(state.shown?.lastRefusal); state.to = "third"; sayYes(); }
    if ([26, 45].includes(seconds)) seen.push(state.shown?.lastRefusal);
    if (seconds === 46) sayYes();
  });
  await step.run();
  assert.deepEqual(seen, ["New is away.", "New is away.", "The plan changed.", "The plan changed."]);
});

void test("after a stop between the yes and the first entry the yes has to hold once more, and once it is recorded it holds for good", async (context) => {
  const good = { old: true, new: true };
  const { step, environment, agreed, sayYes, saveMachines } = await realHost(context, async (seconds) => { if (seconds === 5) await sayYes(); });
  await step.run();
  assert.equal((await agreed(5, 10 * MINUTE)).number, 5);
  await assert.rejects(agreed(5, 10 * MINUTE + 1), { message: "The yes is more than 10 minutes old." });
  await assert.rejects(agreed(5, -1), { message: "The yes is more than 10 minutes old." });
  await saveMachines({ old: 6, new: true });
  await assert.rejects(agreed(5), { message: "old knows third for gateways (number 6); this host's record has no entry." });
  await saveMachines({ old: true, new: false });
  await assert.rejects(agreed(5), { message: "New hasn't reported since Cairn started on the host. Check its connection." });
  await saveMachines(good);
  const entry = await agreed(5);
  // Another move under the same number is not this one.
  await recordOpenMove({ ...entry, at: iso(START) }, environment);
  await assert.rejects(agreed(5, 60 * MINUTE), { message: "The yes is more than 10 minutes old." });
  await recordMoveOutcome(entry, "went-back", environment);
  await recordOpenMove({ ...entry, number: 6 }, environment);
  await saveMachines({ old: true, new: false });
  assert.equal((await agreed(6, 60 * MINUTE)).at, entry.at);
});

void test("after a stop a machine that wasn't on the yes's list of missing ones ends it by name, and one that has reported since doesn't", async (context) => {
  const { step, agreed, sayYes, saveMachines } = await realHost(context, async (seconds) => { if (seconds === 5) await sayYes(); });
  await saveMachines({ old: true, new: true, third: false, fourth: true });
  await step.run();
  await saveMachines({ old: true, new: true, third: true, fourth: true });
  assert.equal((await agreed(5)).number, 5);
  await saveMachines({ old: false, new: true, third: false, fourth: false });
  await assert.rejects(agreed(5), { message: "Not heard from since the yes: Old, fourth." });
});

void test("of two machines with one name, the one that stops reporting after the yes ends it", async (context) => {
  const { step, agreed, sayYes, saveMachines } = await realHost(context, async (seconds) => { if (seconds === 5) await sayYes(); });
  await saveMachines({ old: true, new: true, "twin-one": false, "twin-two": true });
  await step.run();
  assert.equal((await agreed(5)).number, 5);
  await saveMachines({ old: true, new: true, "twin-one": true, "twin-two": false });
  await assert.rejects(agreed(5), { message: "Not heard from since the yes: twin." });
});

void test("an accepted custom Codex image plan publishes a new destination receiver", async context => {
  const { environment, agreed } = await realHost(context, () => Promise.resolve());
  const draft: MovePlan = { ...REAL_PLAN, madeAt: iso(START), copyCheckedAt: iso(START), notReported: [] };
  const customImageId = `sha256:${"a".repeat(64)}`;
  await saveHostGatewaySteps([{ machine: draft.from.nodeId, action: "dispatch",
    request: { step: "prepare-source", phase: "pre-open", attempt: 1, number: 1, recordAt: draft.madeAt, runStartedAt: draft.madeAt,
      old: draft.from.nodeId, destination: draft.to.nodeId },
    finished: { result: { status: "done" }, prepareFacts: { attempt: 1, facts: { step: "prepare-source", engineId: "docker", engineFreeBytes: 1024,
      containers: [{ kind: "codex", name: "codex-lb", volume: "codex-lb-data", id: "a".repeat(64), imageBytes: 1, volumeBytes: 1,
        ports: [], customImageId, architecture: "arm64", createdByCairn: true }] } } } }], environment);
  const receiverKey = "b".repeat(64);
  const port = hostYesPort({ environment, statePath: resolveFleetStatePath(undefined, environment), draft: () => Promise.resolve(draft),
    clock: { now: () => START, async wait() {
      const asked = await readMoveQuestion(environment);
      assert.equal(asked?.machine, draft.to.nodeId);
      assert.equal(asked.makeKey, true);
      await saveMoveAnswer({ machine: asked.machine, question: asked.question, entries: [], receiverKey }, environment);
    } },
  });
  const plan = await port.draft(draft.madeAt);
  assert.equal(plan.customCodexImage, customImageId);
  const yes = { at: iso(START), by: "operator", how: "button", digest: movePlanDigest(plan) } as const;
  await port.saveAcceptedView?.(plan, yes);
  await writeHostMove({ plan, seenAt: yes.at }, environment);
  await saveMoveYes(yes, environment);
  await assert.rejects(agreed(1), /codex-lb.*has not passed/u);
  await assert.rejects(agreed(1, 60 * MINUTE), /yes is more than 10 minutes old/u);
  assert.deepEqual(await readSavedMoveView(environment), { version: 1, plan, at: yes.at, runId: "gateways-1", accepted: true, imageReceiverKey: receiverKey });
});
