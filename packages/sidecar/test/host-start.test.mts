import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { joinDetailsBody, type JoinDetailsFetch } from "@cairn/contract/fleet";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { noteAnnouncedGateways, readAnnouncedRole, readGatewayStanding, readRecordEntries, readRunningMove, recordFirstHost, recordLostMove, recordMoveOutcome, recordOpenMove, resolveHostRecordPaths, saveRecordCopy } from "@cairn/contract/host-record";
import { openProgramRun, resolveProgramRunPath, ROLE_MOVE_RUN, saveProgramRun } from "@cairn/contract/program-run";
import { NotHostError, requireHostStart } from "../src/host-start.ts";

const UPLINK = ["uplink", "example", "test"].join(".");
const QUESTION_MILLISECONDS = 3_000;

const page = (hostNodeId: string, number?: number): JoinDetailsFetch => () => Promise.resolve(new Response(joinDetailsBody({ hostNodeId, browserOrigin: `https://${["browser", "example", "test"].join(".")}`,
  uplinkUrl: `wss://${UPLINK}/connector`, reviewResearchHost: hostNodeId, modelGatewayMachine: null }, number)));
const status = (code: number, body = ""): JoinDetailsFetch => () => Promise.resolve(new Response(body, { status: code }));
const offline: JoinDetailsFetch = () => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }) }));

/** A wait ends when the test steps it or its signal aborts, never by time. */
class SteppedClock implements RetryClock {
  readonly waits: number[] = [];
  readonly #open = new Map<number, () => void>();
  #changed: () => void = () => undefined;
  now(): number { return 0; }
  wait(milliseconds: number, signal: AbortSignal): Promise<void> {
    this.waits.push(milliseconds);
    return new Promise((resolve) => {
      const finish = () => { this.#open.delete(milliseconds); resolve(); };
      if (signal.aborted) { finish(); return; }
      this.#open.set(milliseconds, finish);
      signal.addEventListener("abort", finish, { once: true });
      this.#changed();
    });
  }
  async waiting(milliseconds: number): Promise<void> {
    while (!this.#open.has(milliseconds)) await new Promise<void>((resolve) => { this.#changed = resolve; });
  }
  async step(milliseconds: number): Promise<void> {
    await this.waiting(milliseconds);
    this.#open.get(milliseconds)!();
  }
}

async function host(context: TestContext, answers: JoinDetailsFetch[]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-host-start-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  await recordFirstHost("this", environment);
  const clock = new SteppedClock();
  const shutdown = new AbortController();
  const lines: string[] = [];
  let asked = 0;
  const fetch: JoinDetailsFetch = (url, init) => (answers[asked++] ?? assert.fail("asked after the last answer"))(url, init);
  const start = () => requireHostStart({ nodeId: "this", uplinkHostname: UPLINK, environment, signal: shutdown.signal, report: (line) => lines.push(line), fetch, clock });
  return { start, clock, shutdown, lines, environment, asked: () => asked, ...resolveHostRecordPaths(environment) };
}

void test("the first answer decides the start: itself or an older record starts, an equal or newer one is a fault", async (context) => {
  for (const [name, answer, fault, reported] of [
    ["itself", page("this", 1), false, undefined],
    ["another machine without a number", page("other"), false, /other still answers as host \(no number\)/u],
    ["another machine, same number", page("other", 1), true, undefined],
    ["another machine, higher number", page("other", 7), true, undefined],
  ] as const) {
    const { start, faultPath, lines } = await host(context, [answer]);
    if (fault) await assert.rejects(start(), NotHostError, name);
    else assert.equal(await (await start()).untilAnswered(), undefined, name);
    assert.equal(existsSync(faultPath), fault, name);
    if (reported === undefined) assert.deepEqual(lines, [], name);
    else assert.match(lines.join("\n"), reported, name);
  }
});

void test("a fault outlives a restart without internet, which asks nobody", async (context) => {
  const { start, asked } = await host(context, [page("other", 1), offline]);
  await assert.rejects(start(), NotHostError);
  await assert.rejects(start(), /^NotHostError: Stopped: other answers as host \(number 1\)/u);
  assert.equal(asked(), 1);
});

async function lostDestination(context: TestContext, role: "host" | "gateways") {
  const old = await host(context, [page("this", 3)]);
  const returning = { HOME: join(old.environment.HOME, "returning") };
  const configPath = resolveConfigFilePath(old.environment);
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify({ daemon: { nodeId: "this" } }), { mode: 0o600 });
  const entry = await recordOpenMove({ role, number: 2, previousMachine: "this", machine: "returning", by: "operator", how: "terminal" }, old.environment);
  await recordMoveOutcome(entry, "started", old.environment);
  await saveRecordCopy(await readRecordEntries(old.environment), entry, returning);
  await recordLostMove(entry, old.environment);
  assert.equal(await readRunningMove(old.environment), undefined);
  const announcement = await readAnnouncedRole(role, old.environment);
  assert.deepEqual(announcement, { role, machine: "this", number: 3 });
  assert.ok(announcement);
  return { old, returning, announcement };
}

void test("the lost new host is refused on startup or stopped on reconnect by the newer host number", async (context) => {
  for (const connectsAtStartup of [true, false]) {
    const { old, returning, announcement } = await lostDestination(context, "host");
    assert.equal((await old.start()).number, 3);
    const clock = new SteppedClock();
    let fetch = connectsAtStartup ? page(announcement.machine, announcement.number) : offline;
    const start = () => requireHostStart({ nodeId: "returning", environment: returning, uplinkHostname: UPLINK,
      signal: new AbortController().signal, report: () => undefined, fetch: (url, init) => fetch(url, init), clock });
    if (connectsAtStartup) await assert.rejects(start(), /Stopped: this answers as host \(number 3\)/u);
    else {
      const started = await start();
      assert.equal(started.number, 2);
      const stopped = started.untilAnswered();
      fetch = page(announcement.machine, announcement.number);
      await clock.step(5_000);
      assert.match((await stopped)?.message ?? "", /Stopped: this answers as host \(number 3\)/u);
    }
    assert.equal(existsSync(resolveHostRecordPaths(returning).faultPath), true);
    await assert.rejects(start(), NotHostError);
  }
});

void test("the lost new gateway saves the newer announcement and stays closed", async (context) => {
  const { old, returning, announcement } = await lostDestination(context, "gateways");
  assert.deepEqual(await readGatewayStanding(old.environment, "this"), { kind: "serves" });
  assert.equal(await noteAnnouncedGateways(announcement, "returning", returning), "stops");
  assert.equal(existsSync(resolveHostRecordPaths(returning).gatewayFaultPath), true);
  assert.deepEqual(await readGatewayStanding(returning, "returning"), { kind: "closed", machine: "this", number: 3 });
});

void test("standby recovery failure keeps the host startup refusal and its cause", async (context) => {
  const { start } = await host(context, [page("other", 1)]);
  const refusal = await start().catch((error: unknown) => {
    assert.ok(error instanceof NotHostError);
    return error;
  });
  assert.ok(refusal instanceof NotHostError);
  const cause = new Error("The standby credential differs from the registry.");
  await assert.rejects(refusal.recover(() => Promise.reject(cause)), {
    name: "NotHostError", message: new RegExp(cause.message, "u"), cause,
  });
  await assert.rejects(refusal.recover(() => Promise.resolve(undefined)), error => error === refusal);
});

void test("a start goes on when nobody answers, whatever the reason", async (context) => {
  for (const [name, answer] of [
    ["no DNS", offline], ["502", status(502)], ["530", status(530)], ["not JSON", status(200, "<html>")], ["sign-in redirect", status(302)],
  ] as const) {
    const { start, faultPath } = await host(context, [answer]);
    assert.equal((await start()).number, 1, name);
    assert.equal(existsSync(faultPath), false, name);
  }
  const silent: JoinDetailsFetch = (_url, init) => new Promise((_resolve, reject) => { init.signal!.addEventListener("abort", () => { reject(new Error("aborted")); }); });
  const { start, clock } = await host(context, [silent]);
  const started = start();
  await clock.step(QUESTION_MILLISECONDS);
  assert.equal((await started).number, 1, "timeout");
});

void test("the question repeats from 5 seconds up to 5 minutes and ends with the first answer", async (context) => {
  const { start, clock, asked } = await host(context, [...Array.from({ length: 8 }, () => offline), page("this", 1)]);
  const answered = (await start()).untilAnswered();
  const repeats = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000];
  for (const wait of repeats) await clock.step(wait);
  assert.equal(await answered, undefined);
  assert.equal(asked(), 9);
  assert.deepEqual(clock.waits.filter((wait) => wait !== QUESTION_MILLISECONDS), repeats);
});

void test("a fault found while running is saved before the sidecar is told to stop", async (context) => {
  const { start, clock, faultPath } = await host(context, [offline, page("other", 1)]);
  const savedWhenTold = (await start()).untilAnswered().then((fault) => [fault instanceof NotHostError, existsSync(faultPath)]);
  await clock.step(5_000);
  assert.deepEqual(await savedWhenTold, [true, true]);
});

void test("shutdown ends the asking at once, in a wait and in a question", async (context) => {
  const waiting = await host(context, [offline]);
  const inWait = (await waiting.start()).untilAnswered();
  waiting.shutdown.abort();
  assert.equal(await inWait, undefined);
  assert.equal(waiting.asked(), 1);

  let asking!: () => void;
  const reached = new Promise<void>((resolve) => { asking = resolve; });
  const silent: JoinDetailsFetch = (_url, init) => new Promise((_resolve, reject) => { init.signal!.addEventListener("abort", () => { reject(new Error("aborted")); }); asking(); });
  const questioned = await host(context, [offline, silent]);
  const inQuestion = (await questioned.start()).untilAnswered();
  await questioned.clock.step(5_000);
  await reached;
  questioned.shutdown.abort();
  assert.equal(await inQuestion, undefined);
  assert.equal(questioned.asked(), 2);
});

void test("the question rests while a move is open or its journal is unreadable, is loud on every start, and is asked once the move ended", async (context) => {
  for (const damaged of [false, true]) {
    const { start, clock, lines, asked, faultPath, environment } = await host(context, [page("this", 1)]);
    const run = await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-7", steps: ["copy"] }, environment);
    const path = resolveProgramRunPath(ROLE_MOVE_RUN, environment);
    if (damaged) await writeFile(path, "{");
    await start();
    const started = await start();
    assert.equal(lines.length, 2);
    for (const line of lines) assert.match(line, damaged ? /^can't read .*role-move\.json: .*; not asking who is host$/u : /^move gateways-7 is running; not asking who is host$/u);
    const answered = started.untilAnswered();
    await clock.step(5_000);
    await clock.step(10_000);
    // The next wait shows that the loop has read the open journal.
    await clock.waiting(20_000);
    assert.equal(asked(), 0);
    assert.equal(lines.length, 2);
    await saveProgramRun({ ...run, end: "completed" }, environment);
    await clock.step(20_000);
    assert.equal(await answered, undefined);
    assert.equal(asked(), 1);
    assert.equal(existsSync(faultPath), false);
  }
});

void test("an unreadable journal does not start a host that the record refuses", async (context) => {
  const { start, environment, recordPath } = await host(context, []);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "host-2", steps: ["copy"] }, environment);
  await writeFile(resolveProgramRunPath(ROLE_MOVE_RUN, environment), "{");
  const record = JSON.parse(await readFile(recordPath, "utf8")) as { entries: object[] };
  await writeFile(recordPath, JSON.stringify({ ...record, entries: [...record.entries, { ...record.entries[0], number: 2, machine: "other", how: "button", outcome: "open" }] }));
  await assert.rejects(start(), { name: "NotHostError", message: "Moving host to other (number 2)." });
});

void test("the pause ends once the move journal names a machine ahead, so an old restored host asks and stops", async (context) => {
  const { start, faultPath, environment, asked } = await host(context, [page("other", 4)]);
  const run = await openProgramRun({ run: ROLE_MOVE_RUN, id: "host-2", steps: ["open", "copy"] }, environment);
  await saveProgramRun({
    ...run,
    steps: [
      run.steps[0]!,
      { ...run.steps[1]!, state: "begun", reason: "Waiting for other.", ahead: { machine: "other", role: "host", number: 4, runsOn: "other" } },
    ],
  }, environment);
  await assert.rejects(start(), /^NotHostError: Stopped: other answers as host \(number 4\)/u);
  assert.equal(asked(), 1);
  assert.equal(existsSync(faultPath), true);
});
