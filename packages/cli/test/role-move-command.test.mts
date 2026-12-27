import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { HOST_MOVE_FILE_NAME, HOST_MOVE_YES_FILE_NAME, movePlanDigest, saveMoveYes, writeHostMove } from "@cairn/contract/host-move";
import type { MovePlan } from "@cairn/contract/host-move-view";
import { readRecordEntries, recordMoveOutcome, recordOpenMove, resolveHostRecordPaths } from "@cairn/contract/host-record";
import { openProgramRun, resolveProgramRunPath, ROLE_MOVE_RUN, saveProgramRun, type ProgramRun } from "@cairn/contract/program-run";
import { runRoleMoveCommand } from "../src/role-move-command.ts";

const NOW = Date.parse("2027-01-15T18:30:00.000Z");
const at = (secondsAgo: number) => new Date(NOW - secondsAgo * 1_000).toISOString();
const PLAN: MovePlan = { role: "gateways", from: { nodeId: "old", name: "Old" }, to: { nodeId: "new", name: "New" }, moves: ["The gateways"], away: { minutes: 5, measuredAt: at(60) }, copyCheckedAt: at(60),
  modelCalls: "stop", agents: [], leftovers: [], notReported: [], wayBack: "The old machine starts again.", waitsForWindowsSignIn: false, madeAt: at(60) };
const MOVE = { role: "gateways", number: 7, machine: "new", previousMachine: "old", by: "operator", how: "button" } as const;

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
  const left = () => [journal, plan, yes].map((path) => existsSync(path));
  const programSeen = (secondsAgo: number) => utimes(journal, new Date(at(secondsAgo)), new Date(at(secondsAgo)));
  return { environment, run, lines, warnings, command, journal, plan, yes, left, programSeen };
}

void test("role-move status names the step, what comes next and the reason, and an unreadable journal is no \"none\"", async (context) => {
  const { environment, run, lines, warnings, command, journal, programSeen } = await machine(context);
  const [prepare, wait] = run.steps;
  await saveProgramRun({ ...run, steps: [{ ...prepare!, state: "begun", at: at(30), reason: "disk full" }, wait!] }, environment);
  assert.equal(await command("status"), 0);
  assert.match(lines.join("\n"), /^gateways-7 goes on: prepare since Jan 15, 2027, .+\.\nNext: wait-for-yes\.\nReason: disk full$/u);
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
  assert.deepEqual(lines, ["No move is running."]);
});

void test("role-move end removes the journal, the plan and the yes, also when one is damaged, and can be repeated", async (context) => {
  for (const damaged of ["nothing", "journal", "plan"] as const) {
    const made = await machine(context);
    const { lines, command, left } = made;
    if (damaged !== "nothing") await writeFile(made[damaged], "{");
    await made.programSeen(31);
    assert.equal(await command("end"), 0, damaged);
    assert.deepEqual(left(), [false, false, false], damaged);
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
    ["open", /^Can't end it: moving gateways to new \(number 7\) is open\.$/u, (environment: { HOME: string }) => recordOpenMove(MOVE, environment), 31],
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
    assert.deepEqual(left(), [false, true, true], name);
  }
});

void test("role-move end refuses while a move still goes back or finishes, names who it waits for, and gives it up only by its name", async (context) => {
  const step = (name: string, state: ProgramRun["steps"][number]["state"], reason: string | null = null) => ({ name, state, at: at(60), reason });
  const waits = "Waiting for old: old not reached";
  const toldNobody = "A machine that wasn't told still says open and can't start. The next move corrects that.";
  const startIt = "The old side was not started again. Check that new doesn't run, then start it yourself.";
  for (const { name, does, outcomes, direction, steps, after, says } of [
    { name: "went back on the host, old is away", does: "goes back", outcomes: ["went-back"], direction: "back", steps: [step("start-old-again", "finished"), step("open", "undoing", waits)], after: "went-back", says: [startIt, toldNobody] },
    { name: "still open, a record can't be read", does: "goes back", outcomes: [], direction: "back", steps: [step("start-old-again", "finished"), step("open", "undoing", waits)], after: "went-back", says: [startIt, toldNobody] },
    { name: "stuck before started, a record can't be read", does: "waits", outcomes: [], direction: "forward", steps: [step("open", "finished"), step("copy", "begun", waits), step("started", "waiting")], after: "went-back", says: [startIt, toldNobody] },
    { name: "done on the host, old is away", does: "finishes", outcomes: ["started", "done"], direction: "forward", steps: [step("started", "finished"), step("done", "begun", waits)], after: "done", says: [toldNobody] },
  ] as const) {
    const { environment, run, lines, warnings, command, left, programSeen } = await machine(context);
    await recordOpenMove(MOVE, environment);
    for (const outcome of outcomes) await recordMoveOutcome(MOVE, outcome, environment);
    await saveProgramRun({ ...run, direction, steps: [...steps] }, environment);
    await programSeen(31);
    for (const args of [["end"], ["end", "--give-up", "gateways-6"]]) {
      warnings.length = 0;
      assert.equal(await command(...args), 1, name);
      assert.equal(warnings[0], `Can't end it: gateways-7 still ${does}.`);
      assert.deepEqual(warnings.slice(-2), [`Reason: ${waits}`, "To give it up: cairn role-move end --give-up gateways-7"], name);
    }
    assert.equal(await command("status"), 0, name);
    assert.equal(lines.at(-1), "To give it up: cairn role-move end --give-up gateways-7", name);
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
  // Closed by hand while the journal still goes forward, as the guide says: nothing of the program is left to do.
  const byHand = await machine(context);
  await recordOpenMove(MOVE, byHand.environment);
  await recordMoveOutcome(MOVE, "went-back", byHand.environment);
  await byHand.programSeen(31);
  assert.equal(await byHand.command("end"), 0);
});
