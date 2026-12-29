import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { HOST_MOVE_FILE_NAME, HOST_MOVE_YES_FILE_NAME, MOVE_ANSWER_FILE_NAME, MOVE_QUESTION_FILE_NAME, movePlanDigest, saveMoveYes, writeHostMove } from "@cairn/contract/host-move";
import type { MovePlan } from "@cairn/contract/host-move-view";
import { readRecordEntries, recordMoveOutcome, recordOpenMove, resolveHostRecordPaths, type HostRecordEntry } from "@cairn/contract/host-record";
import { endMoveByHand, openProgramRun, resolveProgramRunPath, ROLE_MOVE_RUN, saveProgramRun, type ProgramRun } from "@cairn/contract/program-run";
import { continueRoleMove, localRecordCopy, roleMoveSteps, type MoveEntry, type RoleMoveParts } from "@cairn/host-service";
import { runRoleMoveCommand } from "../src/role-move-command.ts";

const NOW = Date.parse("2027-01-15T18:30:00.000Z");
const at = (secondsAgo: number) => new Date(NOW - secondsAgo * 1_000).toISOString();
const PLAN: MovePlan = { role: "gateways", from: { nodeId: "old", name: "Old" }, to: { nodeId: "new", name: "New" }, moves: ["The gateways"], away: { minutes: 5, measuredAt: at(60) }, copyCheckedAt: at(60),
  modelCalls: "stop", agents: [], leftovers: [], notReported: [], wayBack: "The old machine starts again.", waitsForWindowsSignIn: false, madeAt: at(60) };
const MOVE = { role: "gateways", number: 7, machine: "new", previousMachine: "old", by: "operator", how: "button" } as const;
const leftBack = (old: string, next: string) => [`If host-record.json on ${old} still says open, change it to went-back and remove receiverKey from that entry. Check that ${next} doesn't run, then start ${old} if it isn't running.`,
  `The record on ${next} may still say open. It can't start then. The next move corrects that.`];
const LEFT_BACK = leftBack("old", "new");
const LEFT_DONE = ["The record on new may still say started. It runs with that. The next move corrects that.",
  "The record on old may still say open. It can't start then. The next move corrects that."];
const step = (name: string, state: ProgramRun["steps"][number]["state"], rest: Partial<ProgramRun["steps"][number]> = {}) => ({ name, state, at: at(60), reason: null, ...rest });

/** A machine with an open run and its files. */
async function machine(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-role-move-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const run = await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-7", steps: ["prepare", "wait-for-yes"] }, environment);
  await writeHostMove({ plan: PLAN, seenAt: at(0) }, environment);
  await saveMoveYes({ digest: movePlanDigest(PLAN), by: "operator", how: "button", at: at(50) }, environment);
  const lines: string[] = [];
  const warnings: string[] = [];
  const command = (...args: string[]) => runRoleMoveCommand(args, { environment, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); }, now: () => NOW });
  const journal = resolveProgramRunPath(ROLE_MOVE_RUN, environment);
  const folder = dirname(resolveHostRecordPaths(environment).recordPath);
  const plan = join(folder, HOST_MOVE_FILE_NAME);
  const yes = join(folder, HOST_MOVE_YES_FILE_NAME);
  const exchange = [MOVE_QUESTION_FILE_NAME, MOVE_ANSWER_FILE_NAME].map((name) => join(folder, name));
  const left = () => [journal, plan, yes].map((path) => existsSync(path));
  const programSeen = (secondsAgo: number) => utimes(journal, new Date(at(secondsAgo)), new Date(at(secondsAgo)));
  return { environment, run, lines, warnings, command, journal, plan, yes, exchange, left, programSeen };
}

void test("role-move status names the step, what comes next and the reason, and an unreadable journal is no \"none\"", async (context) => {
  const { environment, run, lines, warnings, command, journal, programSeen } = await machine(context);
  const [prepare, wait] = run.steps;
  await saveProgramRun({ ...run, steps: [{ ...prepare!, state: "begun", at: at(30), reason: "disk full" }, wait!] }, environment);
  assert.equal(await command("status"), 0);
  assert.match(lines.join("\n"), /^gateways-7 goes on: prepare since Jan 15, 2027, .+\.\nNext: wait-for-yes\.\nReason: disk full\nTo end it: cairn role-move end$/u);
  lines.length = 0;
  await saveProgramRun({ ...run, direction: "back", reason: "New has not reported.", end: "went-back" }, environment);
  assert.equal(await command("status"), 0);
  assert.match(lines.join("\n"), /^gateways-7 went back since .+\nReason: New has not reported\.$/u);
  lines.length = 0;
  // The reason of a step's last try is no longer the reason of the move.
  await saveProgramRun({ ...run, steps: [{ ...prepare!, state: "begun", at: at(30), reason: "disk full" }, wait!], reason: "The record says went back.", end: "went-back" }, environment);
  assert.equal(await command("status"), 0);
  assert.match(lines.join("\n"), /\nReason: The record says went back\.$/u);
  await writeFile(journal, "{");
  await programSeen(31);
  assert.equal(await command("status"), 1);
  assert.match(warnings[0]!, /^Can't read .*role-move\.json: /u);
  assert.equal(warnings[1], "To remove it: cairn role-move end");
  await recordOpenMove(MOVE, environment);
  assert.equal(await command("status"), 1);
  assert.equal(warnings[3], "Can't end it: moving gateways to new (number 7) is open.");
  lines.length = 0;
  await rm(journal);
  assert.equal(await command("status"), 0);
  const alone = ["Moving gateways to new (number 7) is open. No steps are saved here.", endMoveByHand(environment)];
  assert.deepEqual(lines, alone);
  // The journal of an earlier move that is over says nothing about this one.
  await saveProgramRun({ ...run, id: "gateways-6", end: "completed" }, environment);
  assert.equal(await command("status"), 0);
  assert.deepEqual(lines.slice(-2), alone);
  assert.equal(await command("end"), 1);
  assert.equal((await readRecordEntries(environment)).at(-1)!.outcome, "open", "never cleared blindly");
  await writeFile(resolveHostRecordPaths(environment).recordPath, "{");
  warnings.length = 0;
  assert.equal(await command("status"), 1);
  assert.match(warnings[1], /^See https:.*troubleshooting\.md#no-move-can-start$/u);
});

void test("role-move end removes the journal, the plan, the yes and a question left behind, also when one is damaged, and can be repeated", async (context) => {
  for (const damaged of ["nothing", "journal", "plan"] as const) {
    const made = await machine(context);
    const { lines, command, left, exchange } = made;
    // As a program leaves them that died while it asked.
    for (const path of exchange) await writeFile(path, "{}");
    if (damaged !== "nothing") await writeFile(made[damaged], "{");
    await made.programSeen(31);
    if (damaged === "nothing") {
      assert.equal(await command("status"), 0);
      assert.equal(lines.at(-1), "To end it: cairn role-move end");
      await rm(made.journal);
      assert.equal(await command("status"), 0);
      assert.deepEqual(lines.slice(-2), ["No move is running.", "To clear leftover move files: cairn role-move end"]);
    }
    assert.equal(await command("end"), 0, damaged);
    assert.deepEqual(left(), [false, false, false], damaged);
    assert.deepEqual(exchange.map((path) => existsSync(path)), [false, false], damaged);
    assert.equal(lines.at(-1), "Ended.");
    assert.equal(await command("end"), 0);
    assert.equal(lines.at(-1), "No move is running.");
  }
});

void test("role-move end removes what is left of an ended or half removed move, and the journal goes last", async (context) => {
  const ended = await machine(context);
  await saveProgramRun({ ...ended.run, end: "completed" }, ended.environment);
  await ended.programSeen(31);
  assert.equal(await ended.command("end"), 0);
  assert.deepEqual(ended.left(), [false, false, false]);
  assert.equal(ended.lines.at(-1), "Ended.");
  const withoutJournal = await machine(context);
  await rm(withoutJournal.journal);
  assert.equal(await withoutJournal.command("end"), 0);
  assert.deepEqual(withoutJournal.left(), [false, false, false]);
  assert.equal(withoutJournal.lines.at(-1), "Ended.");
  for (const [stuck, left] of [["yes", [true, true, true]], ["plan", [true, true, false]]] as const) {
    const made = await machine(context);
    // A folder in the file's place stops the command there.
    await rm(made[stuck]);
    await mkdir(made[stuck]);
    await made.programSeen(31);
    assert.equal(await made.command("end"), 1, stuck);
    assert.deepEqual(made.left(), left, stuck);
    await rm(made[stuck], { recursive: true });
    assert.equal(await made.command("end"), 0, stuck);
    assert.deepEqual(made.left(), [false, false, false], stuck);
  }
});

void test("role-move end changes nothing while the record has a running move, can't be read, or the program still runs", async (context) => {
  for (const [name, warning, prepare, secondsAgo] of [
    ["open", /^Can't end it: gateways-7 still waits\.$/mu, (environment: { HOME: string }) => recordOpenMove(MOVE, environment), 31],
    ["started", /^Can't end it: moving gateways to new \(number 7\) is started\.$/u, async (environment: { HOME: string }) => { await recordOpenMove(MOVE, environment); await recordMoveOutcome(MOVE, "started", environment); }, 31],
    ["damaged record", /^Can't read .*host-record\.json: /u, (environment: { HOME: string }) => writeFile(resolveHostRecordPaths(environment).recordPath, "{"), 31],
    ["running", /^Can't end it: the move program was at work in the last 30 seconds\.$/u, () => Promise.resolve(), 29],
    ["running, journal damaged", /^Can't end it: the move program was at work in the last 30 seconds\.$/u, (environment: { HOME: string }) => writeFile(resolveProgramRunPath(ROLE_MOVE_RUN, environment), "{"), 29],
  ] as const) {
    const { environment, warnings, command, journal, left, programSeen } = await machine(context);
    await prepare(environment);
    await programSeen(secondsAgo);
    const { recordPath } = resolveHostRecordPaths(environment);
    const record = existsSync(recordPath) ? await readFile(recordPath, "utf8") : undefined;
    assert.equal(await command("end"), 1, name);
    assert.match(warnings.join("\n"), warning, name);
    assert.deepEqual(left(), [true, true, true], name);
    assert.equal(existsSync(recordPath) ? await readFile(recordPath, "utf8") : undefined, record, name);
    if (record === undefined) continue;
    // The other machine of a move has no journal.
    await rm(journal);
    assert.equal(await command("end"), 1, name);
    assert.match(warnings.at(-1)!, name === "open" ? /^Can't end it: moving gateways to new \(number 7\) is open\.$/u : warning, name);
    assert.deepEqual(left(), [false, true, true], name);
  }
});

void test("role-move end refuses while a move still goes back or finishes, names who it waits for, and gives it up only by its name", async (context) => {
  const waits = "Waiting for old: old not reached";
  for (const { name, does, outcomes, direction, steps, after, says } of [
    { name: "went back on the host, old is away", does: "goes back", outcomes: ["went-back"], direction: "back", steps: [step("start-old-again", "finished"), step("open", "undoing", { reason: waits })], after: "went-back", says: LEFT_BACK },
    { name: "still open, a record can't be read", does: "goes back", outcomes: [], direction: "back", steps: [step("start-old-again", "finished"), step("open", "undoing", { reason: waits })], after: "went-back", says: LEFT_BACK },
    { name: "stuck before started, a record can't be read", does: "waits", outcomes: [], direction: "forward", steps: [step("open", "finished"), step("copy", "begun", { reason: waits }), step("started", "waiting")], after: "went-back", says: LEFT_BACK },
    { name: "stopped before started, nothing failed", does: "waits", outcomes: [], direction: "forward", steps: [step("open", "finished"), step("copy", "begun"), step("started", "waiting")], after: "went-back", says: LEFT_BACK },
    { name: "done on the host, old is away", does: "finishes", outcomes: ["started", "done"], direction: "forward", steps: [step("open", "finished"), step("started", "finished"), step("done", "begun", { reason: waits })], after: "done", says: LEFT_DONE },
  ] as const) {
    const { environment, run, lines, warnings, command, left, programSeen } = await machine(context);
    await recordOpenMove(MOVE, environment);
    for (const outcome of outcomes) await recordMoveOutcome(MOVE, outcome, environment);
    await saveProgramRun({ ...run, direction, steps: [...steps] }, environment);
    await programSeen(31);
    const hasFailed = steps.some(({ reason }) => reason !== null);
    for (const args of [["end"], ["end", "--give-up", "gateways-6"]]) {
      warnings.length = 0;
      assert.equal(await command(...args), 1, name);
      assert.equal(warnings[0], `Can't end it: gateways-7 still ${does}.`);
      assert.deepEqual(warnings.slice(-2), [hasFailed ? `Reason: ${waits}` : "Next: started.", "To give it up: cairn role-move end --give-up gateways-7"], name);
    }
    assert.equal(await command("status"), 0, name);
    if (hasFailed) assert.equal(lines.at(-1), "To give it up: cairn role-move end --give-up gateways-7", name);
    await programSeen(29);
    assert.equal(await command("end", "--give-up", "gateways-7"), 1, name);
    assert.equal(warnings.at(-1), "Can't end it: the move program was at work in the last 30 seconds.");
    assert.deepEqual(left(), [true, true, true], name);
    await programSeen(31);
    lines.length = 0;
    assert.equal(await command("end", "--give-up", "gateways-7"), 0, name);
    assert.deepEqual(left(), [false, false, false], name);
    assert.deepEqual(lines.slice(lines.indexOf("Ended.") + 1), says, name);
    assert.equal((await readRecordEntries(environment))[0]?.outcome, after, name);
  }
});

void test("role-move end clears away a move that a person or a newer move closed in the record, and says what is left", async (context) => {
  const waits = step("copy", "begun", { reason: "The host's record has a newer gateways entry (number 8).", ahead: { machine: "new", role: "gateways", number: 7, runsOn: "new" } });
  const newer = { ...MOVE, number: 8, machine: "third", at: at(0), outcome: "done" } as const;
  const own = { ...MOVE, at: at(60) };
  const isHost = (name: string) => ({ ...own, role: "host", number: 1, machine: name, previousMachine: null, how: "setup", outcome: "done" }) as const;
  const startOld = "Check that new doesn't run, then start old if it isn't running.";
  for (const { name, entries, direction = "forward", steps, says } of [
    { name: "closed before it opened anything", entries: [{ ...own, outcome: "went-back" }], steps: [step("open", "waiting")], says: [] },
    { name: "went back by hand", entries: [{ ...own, outcome: "went-back" }], steps: [step("open", "finished"), { ...waits, ahead: undefined }], says: LEFT_BACK },
    { name: "done by hand", entries: [{ ...own, outcome: "done" }], steps: [step("open", "finished"), step("started", "finished"), step("done", "waiting")], says: LEFT_DONE },
    // This machine's own record is right already, so nothing is said about it.
    { name: "the old machine is this host, went back", entries: [{ ...own, outcome: "went-back" }, isHost("old")], steps: [step("open", "finished"), step("copy", "begun")], says: [startOld, LEFT_BACK[1]!] },
    { name: "the new machine is this host, went back", entries: [{ ...own, outcome: "went-back" }, isHost("new")], steps: [step("open", "finished"), step("copy", "begun")], says: [LEFT_BACK[0]!] },
    { name: "the old machine is this host, done", entries: [{ ...own, outcome: "done" }, isHost("old")], steps: [step("open", "finished"), step("done", "waiting")], says: [LEFT_DONE[0]!] },
    { name: "a move of the host, went back", entries: [{ ...own, role: "host", outcome: "went-back" }], steps: [step("open", "finished"), step("copy", "begun")], says: [startOld, LEFT_BACK[1]!] },
    { name: "no entry, and the old side may be stopped", entries: [], steps: [step("open", "finished"), step("copy", "begun")], says: leftBack("the old machine", "the new machine") },
    { name: "a machine was away before anything opened", entries: [], direction: "back", steps: [step("start-old-again", "finished"), step("open", "undoing", { reason: "Waiting for old: old not reached" })], says: [] },
    { name: "a newer entry", entries: [{ ...own, outcome: "went-back" }, newer], steps: [step("open", "finished"), waits], says: [] },
  ] as ReadonlyArray<{ name: string; entries: HostRecordEntry[]; direction?: "back"; steps: ProgramRun["steps"]; says: readonly string[] }>) {
    const { environment, run, lines, command, left, programSeen } = await machine(context);
    const { recordPath } = resolveHostRecordPaths(environment);
    const record = JSON.stringify({ version: 1, entries });
    await writeFile(recordPath, record, { mode: 0o600 });
    await saveProgramRun({ ...run, id: `${entries[0]?.role ?? "gateways"}-7`, direction, steps }, environment);
    await programSeen(31);
    assert.equal(await command("status"), 0, name);
    if (steps.some(({ reason }) => reason !== null)) assert.equal(lines.at(-1), "To end it: cairn role-move end", name);
    assert.equal(await command("end"), 0, name);
    assert.deepEqual(lines.slice(lines.indexOf("Ended.") + 1), says, name);
    assert.deepEqual(left(), [false, false, false], name);
    assert.equal(await readFile(recordPath, "utf8"), record, name);
  }
});

void test("a machine that is ahead for the other role stops the end until the host's record has a higher done entry of that role", async (context) => {
  const { environment, run, warnings, command, programSeen } = await machine(context);
  await programSeen(31);
  const aheadForHost = step("copy", "begun", { reason: "Waiting for new.", ahead: { machine: "new", role: "host", number: 4, runsOn: "new" } });
  const ofHost = (number: number, outcome: HostRecordEntry["outcome"]) => ({ ...MOVE, role: "host", number, at: at(60), outcome }) as const;
  const own = { ...MOVE, at: at(60), outcome: "open" } as const;
  await saveProgramRun({ ...run, steps: [step("open", "finished"), aheadForHost] }, environment);
  await programSeen(31);
  for (const [entries, says] of [
    [[own], "a machine is ahead"], [[own, ofHost(4, "done")], "a machine is ahead"], [[own, ofHost(5, "went-back")], "a machine is ahead"],
    [[{ ...own, outcome: "went-back" }, { ...own, number: 8, outcome: "done" }], "a machine is ahead"], [[own, ofHost(5, "done")], "gateways-7 still waits"],
  ] as const) {
    warnings.length = 0;
    await writeFile(resolveHostRecordPaths(environment).recordPath, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
    assert.equal(await command("end"), 1);
    assert.equal(warnings[0], `Can't end it: ${says}.`);
  }
});

void test("a move that stopped because the new machine is ahead is neither ended nor given up, and the guide's steps clear the way for the next one", async (context) => {
  const { environment: { HOME: root }, warnings, lines, command, left, programSeen, environment } = await machine(context);
  const home = (name: string) => name === "host" ? environment : { HOME: join(root, "others", name) };
  const save = async (name: string, entries: readonly HostRecordEntry[]) => {
    const { recordPath } = resolveHostRecordPaths(home(name));
    await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
    await writeFile(recordPath, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
  };
  const copies = { host: localRecordCopy("host", environment), old: localRecordCopy("old", home("old")), new: localRecordCopy("new", home("new")) };
  const parts = (entry: MoveEntry): RoleMoveParts => ({ copies, reference: entry, entry: () => Promise.resolve(entry), prepare: [], isOldRunning: () => Promise.resolve(false), startOldAgain: () => { throw new Error("The old side must not start."); }, move: [], start: [],
    isOldGivenUp: () => Promise.resolve(false), forgetPlan: () => Promise.resolve(), report: () => undefined });
  const first = { ...MOVE, at: at(600) }, done = { ...first, number: 3, machine: "old", previousMachine: "new", outcome: "done" } as const;
  // The host's disk was put back to before number 7, which is done on the other machines.
  await save("host", [done]);
  for (const name of ["old", "new"]) await save(name, [done, { ...first, outcome: "done" }]);
  const steps = (entry: MoveEntry) => roleMoveSteps(parts(entry)).map(({ name }) => name);
  await rm(resolveProgramRunPath(ROLE_MOVE_RUN, environment));
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-7", steps: steps(first) }, environment);
  assert.equal(await continueRoleMove(parts(first), { environment }), "again");
  await programSeen(31);
  const wayOut = /\nReason: Waiting for old: its record says gateways 7 to new is done, which doesn't fit the host's\.\nold says new runs the gateways\.\nTo correct the record: https:\S+\/docs\/wiki\/install\/troubleshooting\.md#no-move-can-start$/u;
  for (const args of [["end"], ["end", "--give-up", "gateways-7"]]) {
    assert.equal(await command(...args), 1);
    assert.equal(warnings.at(-5), "Can't end it: a machine is ahead.");
    assert.match(warnings.join("\n"), wayOut);
  }
  assert.equal(await command("status"), 0);
  assert.match(lines.join("\n"), wayOut);
  assert.deepEqual(left(), [true, true, true]);
  // The guide, steps 4 and 5: one higher than the number in the message, for the machine that runs the gateways.
  await save("host", [done, { ...first, number: 8, previousMachine: "old", how: "terminal", outcome: "done" }]);
  assert.equal(await continueRoleMove(parts(first), { environment }), "again");
  await programSeen(31);
  assert.equal(await command("end"), 0);
  assert.equal(lines.at(-1), "Ended.");
  const next = { ...first, number: 9, machine: "old", previousMachine: "new", at: at(0) };
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-9", steps: steps(next) }, environment);
  assert.equal(await continueRoleMove(parts(next), { environment }), "completed");
  for (const name of ["host", "old", "new"]) assert.deepEqual((await readRecordEntries(home(name))).map(({ number, outcome }) => [number, outcome]), [[3, "done"], [8, "done"], [9, "done"]], name);
});
