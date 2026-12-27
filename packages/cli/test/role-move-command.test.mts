import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { movePlanDigest, readHostMove, readMoveYes, saveMoveYes, writeHostMove } from "@cairn/contract/host-move";
import type { MovePlan } from "@cairn/contract/host-move-view";
import { recordMoveOutcome, recordOpenMove, resolveHostRecordPaths } from "@cairn/contract/host-record";
import { openProgramRun, resolveProgramRunPath, ROLE_MOVE_RUN, saveProgramRun } from "@cairn/contract/program-run";
import { runRoleMoveCommand } from "../src/role-move-command.ts";

const NOW = Date.parse("2027-01-15T18:30:00.000Z");
const at = (secondsAgo: number) => new Date(NOW - secondsAgo * 1_000).toISOString();
const PLAN: MovePlan = { role: "gateways", from: { nodeId: "old", name: "Old" }, to: { nodeId: "new", name: "New" }, moves: ["The gateways"], away: { minutes: 5, measuredAt: at(60) }, copyCheckedAt: at(60),
  modelCalls: "stop", agents: [], leftovers: [], wayBack: "The old machine starts again.", waitsForWindowsSignIn: false, madeAt: at(60) };
const MOVE = { role: "gateways", number: 7, machine: "new", previousMachine: "old", by: "operator", how: "button" } as const;

/** A machine with an open run whose program was last seen some seconds ago. */
async function machine(context: TestContext, secondsAgo = 31) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-role-move-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const run = await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-7", steps: ["prepare", "wait-for-yes"] }, environment);
  await writeHostMove({ plan: PLAN, seenAt: at(secondsAgo) }, environment);
  await saveMoveYes({ digest: movePlanDigest(PLAN), by: "operator", how: "button", at: at(50) }, environment);
  const lines: string[] = [];
  const warnings: string[] = [];
  const command = (action: string) => runRoleMoveCommand([action], { environment, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); }, now: () => NOW });
  const journal = resolveProgramRunPath(ROLE_MOVE_RUN, environment);
  const left = async () => [existsSync(journal), await readHostMove(environment) !== undefined, await readMoveYes(environment) !== undefined];
  return { environment, run, lines, warnings, command, journal, left };
}

void test("role-move status names the step, what comes next and the reason, and an unreadable journal is no \"none\"", async (context) => {
  const { environment, run, lines, warnings, command, journal } = await machine(context);
  const [prepare, wait] = run.steps;
  await saveProgramRun({ ...run, steps: [{ ...prepare!, state: "begun", at: at(30), reason: "disk full" }, wait!] }, environment);
  assert.equal(await command("status"), 0);
  assert.match(lines.join("\n"), /^gateways-7 goes on: prepare since Jan 15, 2027, .+\.\nNext: wait-for-yes\.\nReason: disk full$/u);
  lines.length = 0;
  await saveProgramRun({ ...run, end: "went-back" }, environment);
  assert.equal(await command("status"), 0);
  assert.match(lines.join("\n"), /^gateways-7 went back since /u);
  await writeFile(journal, "{");
  assert.equal(await command("status"), 1);
  assert.match(warnings.join("\n"), /^Can't read .*role-move\.json: .+ To remove it: cairn role-move end$/u);
  lines.length = 0;
  await rm(journal);
  assert.equal(await command("status"), 0);
  assert.deepEqual(lines, ["No move is running."]);
});

void test("role-move end removes an open or damaged journal with the plan and the yes, and can be repeated", async (context) => {
  for (const damaged of [false, true]) {
    const { lines, command, journal, left } = await machine(context);
    if (damaged) await writeFile(journal, "{");
    assert.equal(await command("end"), 0);
    assert.deepEqual(await left(), [false, false, false]);
    assert.equal(lines.at(-1), "Ended.");
    assert.equal(await command("end"), 0);
    assert.equal(lines.at(-1), "No move is running.");
  }
});

void test("role-move end changes nothing while the record has a running move, can't be read, or the program still runs", async (context) => {
  for (const [name, warning, prepare, secondsAgo] of [
    ["open", /^Can't end it: moving gateways to new \(number 7\) is open\.$/u, (environment: { HOME: string }) => recordOpenMove(MOVE, environment), 31],
    ["started", /^Can't end it: moving gateways to new \(number 7\) is started\.$/u, async (environment: { HOME: string }) => { await recordOpenMove(MOVE, environment); await recordMoveOutcome(MOVE, "started", environment); }, 31],
    ["damaged record", /^Can't read .*host-record\.json: /u, (environment: { HOME: string }) => writeFile(resolveHostRecordPaths(environment).recordPath, "{"), 31],
    ["running", /^Can't end it: the move program is still running\.$/u, () => Promise.resolve(), 29],
  ] as const) {
    const { environment, warnings, command, left } = await machine(context, secondsAgo);
    await prepare(environment);
    assert.equal(await command("end"), 1, name);
    assert.match(warnings.join("\n"), warning, name);
    assert.deepEqual(await left(), [true, true, true], name);
  }
});
