import assert from "node:assert/strict";
import { existsSync, linkSync, renameSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fsSync, { promises as fsPromises } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import test, { type TestContext } from "node:test";
import { isMarkedGeminiAgent } from "../src/gemini-agent-proof.ts";
import { geminiChildEnvironment } from "../src/gemini-launch-env.ts";
import { runGeminiStarter } from "../src/gemini-starter.ts";
import { decideGeminiLaunch, endGeminiLaunch, expireGeminiLaunches, geminiLaunchLine, prepareGeminiWindowsLauncher, protectGeminiLaunchRoot } from "../src/gemini-windows-launcher.ts";
import { retireLauncherAfterExit } from "../src/managed-pane-launch.ts";
import { CONNECTOR_TEST_HANG_CEILING_MILLISECONDS } from "./support/await-with-deadline.mts";

const bounded = { timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS };

async function fixture(context: { after(cleanup: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "cairn-launcher-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const prepare = () => prepareGeminiWindowsLauncher({ root, shell: "ps", executable: process.execPath,
    args: ["-e", ""], childEnv: geminiChildEnvironment("http://127.0.0.1:18470"), variables: { CAIRN_START_ATTEMPT: "attempt" } })!;
  return { root, prepare };
}

const silent = () => {};

void test("cancel and the starter compete for one file, and exactly one wins", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const cancelled = prepare();
  assert.equal(await cancelled.armed(), true);
  assert.equal(await cancelled.disarm(), true);
  assert.equal(await cancelled.armed(), false);
  assert.equal(await runGeminiStarter(cancelled.marker.script, process.env, silent), 1);
  const claimed = prepare();
  assert.equal(await runGeminiStarter(claimed.marker.script, process.env, silent), 0);
  assert.equal(await claimed.disarm(), false);
  assert.equal(await claimed.ownerPid(), process.pid);
  let raced = cancelled;
  // Repeated, because one race can miss the moment at which both would win.
  for (let turn = 0; turn < 20; turn += 1) {
    raced = prepare();
    const [exit, won] = await Promise.all([runGeminiStarter(raced.marker.script, process.env, silent), raced.disarm()]);
    assert.equal(won, exit === 1);
    assert.equal(existsSync(raced.marker.record!), !won);
  }
  await cancelled.finish(undefined, () => true);
  const left = await readdir(root);
  await raced.finish(undefined, () => false);
  assert.deepEqual(await readdir(root), left);
  assert.ok(!(await readdir(root)).some(name => name.startsWith(cancelled.marker.script.slice(root.length + 1, -".args.json".length))));
});

void test("the proof accepts the record the starter wrote, and reads a missing one as not yet", bounded, async context => {
  const { prepare } = await fixture(context);
  const launcher = prepare();
  const prove = (pid: number, startedAtMs: number) => isMarkedGeminiAgent(
    { ...launcher.marker, childEnv: geminiChildEnvironment("http://127.0.0.1:18470") }, { pid, startedAtMs }, {
      platform: "win32", onDiagnostic: silent, readEnvironment: () => assert.fail("Windows never reads a process environment"),
      windowsPrivacy: { fileIsPrivate: () => Promise.resolve(true), makePrivateDirectory: () => Promise.resolve(true) },
    });
  assert.equal(await prove(11, 11_000), undefined);
  await runGeminiStarter(launcher.marker.script, process.env, silent);
  const record = JSON.parse(await readFile(launcher.marker.record!, "utf8")) as { processId: number; clockBeforeStartMs: number };
  assert.equal(await prove(record.processId, record.clockBeforeStartMs), true);
});

void test("expiry leaves launches younger than the limit", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const [waiting, claimed] = [prepare(), prepare()];
  await runGeminiStarter(claimed.marker.script, process.env, silent);
  const all = (await readdir(root)).sort();
  await expireGeminiLaunches(root, 60_000, Date.now() + 30_000, assert.ifError);
  assert.deepEqual((await readdir(root)).sort(), all);
  assert.equal(await waiting.armed(), true);
  await expireGeminiLaunches(root, 60_000, Date.now() + 120_000, assert.ifError);
  // The claim names this process, which runs. The untaken one keeps a mark that it never ran.
  const gone = waiting.marker.script.slice(root.length + 1);
  assert.deepEqual((await readdir(root)).sort(), all.map(name => name === gone ? gone.replace("args.json", "never-ran") : name).sort());
});

void test("expiry leaves an old launch that its starter has just taken", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const { script } = prepare().marker;
  const old = new Date(Date.now() - 120_000);
  await utimes(script, old, old);
  await link(script, `${script.slice(0, -".args.json".length)}.taken`);
  await expireGeminiLaunches(root, 60_000, Date.now(), assert.ifError);
  assert.equal(existsSync(script), true);
});

const STARTER_PID = 111_111, AGENT_PID = 222_222;

/** A launch as a killed starter leaves it: its claim names `STARTER_PID` and its record `AGENT_PID`. */
async function claimedLaunch(root: string, launcher: ReturnType<Awaited<ReturnType<typeof fixture>>["prepare"]>) {
  await runGeminiStarter(launcher.marker.script, process.env, silent);
  const stem = launcher.marker.script.slice(0, -".args.json".length);
  await rename(`${stem}.claim-${process.pid}`, `${stem}.claim-${STARTER_PID}`);
  await writeFile(launcher.marker.record!, JSON.stringify({ processId: AGENT_PID }));
  return stem.slice(root.length + 1);
}

/** Replaces the liveness check: a pid in `running` runs, any other has ended. */
function processes(context: TestContext, running: Set<number>, code = "ESRCH") {
  context.mock.method(process, "kill", (pid: number) => {
    if (running.has(pid)) return true;
    throw Object.assign(new Error("not running"), { code });
  });
}

const launchFiles = async (root: string, id: string) => (await readdir(root)).filter(name => name.includes(id));

/** A clock on which every file of a test is two minutes old. */
const laterMs = () => Date.now() + 120_000;

void test("finish on a claimed launch keeps its files until the recorded agy has ended too", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const launcher = prepare();
  const id = await claimedLaunch(root, launcher);
  const running = new Set([AGENT_PID]);
  processes(context, running);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let reported = false;
  let onExit = () => {};
  const exited = new Promise<void>(resolve => { onExit = () => { reported = true; resolve(); }; });
  await launcher.finish(undefined, () => true, assert.ifError, onExit);
  assert.equal(reported, false);
  assert.ok((await launchFiles(root, id)).includes(`${id}.record.json`));
  running.clear();
  context.mock.timers.tick(60_000);
  await exited;
  assert.deepEqual(await launchFiles(root, id), []);
});

void test("finish reports the end of a launch whose files the expiry removed first", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const launcher = prepare();
  const id = await claimedLaunch(root, launcher);
  const running = new Set([AGENT_PID]);
  processes(context, running);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let reported = false;
  let onExit = () => {};
  const exited = new Promise<void>(resolve => { onExit = () => { reported = true; resolve(); }; });
  await launcher.finish(undefined, () => true, assert.ifError, onExit);
  running.clear();
  await expireGeminiLaunches(root, 60_000, laterMs(), assert.ifError);
  assert.deepEqual(await launchFiles(root, id), []);
  context.mock.timers.tick(60_000);
  await exited;
  assert.equal(reported, true);
});

void test("finish reports the end of a launch also when its cleanup fails", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const launcher = prepare();
  const id = await claimedLaunch(root, launcher);
  processes(context, new Set());
  // A folder among the launch's files can't be removed like a file.
  await mkdir(join(root, `${id}.folder`));
  const errors: unknown[] = [];
  let onExit = () => {};
  const exited = new Promise<void>(resolve => { onExit = resolve; });
  await launcher.finish(undefined, () => true, error => errors.push(error), onExit);
  await exited;
  assert.equal(errors.length, 1);
});

void test("expiry removes all of an old launch's files once neither process runs, and nothing else", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const [ended, agentRuns, halfTaken, unreadable] = [prepare(), prepare(), prepare(), prepare()];
  const [endedId, runningId] = [await claimedLaunch(root, ended), await claimedLaunch(root, agentRuns)];
  await writeFile(ended.marker.record!, JSON.stringify({ processId: AGENT_PID + 1 }));
  // A starter that died between the link and the rename, and a temporary file of the arguments' write.
  const halfId = halfTaken.marker.script.slice(root.length + 1, -".args.json".length);
  await link(halfTaken.marker.script, join(root, `${halfId}.taken`));
  await writeFile(join(root, `.${halfId}.args.json.${halfId}.tmp`), "");
  const unreadableId = await claimedLaunch(root, unreadable);
  await writeFile(unreadable.marker.record!, "{");
  await writeFile(join(root, "notes.txt"), "");
  processes(context, new Set([AGENT_PID]));
  const nowMs = laterMs();
  await expireGeminiLaunches(root, 180_000, nowMs, assert.ifError);
  assert.ok((await launchFiles(root, unreadableId)).length > 0);
  await expireGeminiLaunches(root, 60_000, nowMs, assert.ifError);
  for (const id of [endedId, unreadableId]) assert.deepEqual(await launchFiles(root, id), []);
  // The half-claimed one never ran, which a later restart still has to learn.
  assert.deepEqual((await launchFiles(root, halfId)).sort(), [`${halfId}.go`, `${halfId}.never-ran`]);
  assert.equal(endGeminiLaunch(halfTaken.marker.script), "never-ran");
  assert.ok((await launchFiles(root, runningId)).length > 0);
  assert.ok((await readdir(root)).includes("notes.txt"));
});

void test("expiry leaves a launch whose starter takes it during the sweep", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const launch = prepare();
  const id = launch.marker.script.slice(root.length + 1, -".args.json".length);
  await writeFile(launch.marker.record!, JSON.stringify({ processId: AGENT_PID }));
  const nowMs = laterMs();
  // The sweep asks for this process between its listing and its own claim, so the starter wins right there.
  context.mock.method(process, "kill", () => {
    linkSync(launch.marker.script, join(root, `${id}.taken`));
    throw Object.assign(new Error("ended"), { code: "ESRCH" });
  });
  await expireGeminiLaunches(root, 60_000, nowMs, assert.ifError);
  assert.ok((await readdir(root)).includes(`${id}.args.json`));
});

void test("expiry goes on past a name it can't remove, and keeps a launch whose process can't be checked", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const [stuck, other] = [prepare(), prepare()];
  const stuckId = stuck.marker.script.slice(root.length + 1, -".args.json".length);
  await mkdir(join(root, `${stuckId}.folder`));
  const nowMs = laterMs();
  const errors: unknown[] = [];
  await expireGeminiLaunches(root, 60_000, nowMs, error => errors.push(error));
  assert.equal(errors.length, 1);
  assert.equal(existsSync(other.marker.script), false);
  const claimed = prepare();
  const claimedId = await claimedLaunch(root, claimed);
  let code = "EINVAL";
  context.mock.method(process, "kill", () => { throw Object.assign(new Error("no answer"), { code }); });
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let onExit = () => {};
  const exited = new Promise<void>(resolve => { onExit = resolve; });
  errors.length = 0;
  await claimed.finish(undefined, () => true, error => errors.push(error), onExit);
  assert.ok(errors.length > 0);
  await expireGeminiLaunches(root, 60_000, laterMs(), () => {});
  assert.ok((await launchFiles(root, claimedId)).length > 0);
  // finish treated it as running, so it looks again.
  code = "ESRCH";
  context.mock.timers.tick(60_000);
  await exited;
});

/** A launch whose starter linked `.taken` and then could not rename. */
async function halfClaimed(root: string, script: string) {
  const id = script.slice(root.length + 1, -".args.json".length);
  await link(script, join(root, `${id}.taken`));
  return id;
}

void test("a half-claimed launch is believed for a few seconds, then ends as never run and no starter runs it", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const { script, record } = prepare().marker;
  const id = await halfClaimed(root, script);
  assert.equal(endGeminiLaunch(script), undefined);
  assert.equal(existsSync(script), true);
  const later = Date.now() + 10_000;
  context.mock.method(Date, "now", () => later);
  assert.equal(endGeminiLaunch(script), "never-ran");
  assert.deepEqual(await launchFiles(root, id), []);
  assert.equal(await runGeminiStarter(script, process.env, silent), 1);
  assert.equal(existsSync(record!), false);
});

void test("a starter that comes back after its launch was given up does not run agy", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const { script, record } = prepare().marker;
  // Whoever gives up holds this name, also when the starter's own rename still goes through.
  await link(script, `${script.slice(0, -".args.json".length)}.go`);
  assert.equal(await runGeminiStarter(script, process.env, silent), 1);
  assert.equal(existsSync(record!), false);
  assert.ok((await readdir(root)).length > 0);
  // A restart takes `.go` away again, after the arguments file: a starter that wakes then finds nothing to run.
  const second = prepare().marker;
  await link(second.script, `${second.script.slice(0, -".args.json".length)}.go`);
  assert.equal(endGeminiLaunch(second.script), "never-ran");
  assert.ok(!(await readdir(root)).includes(`${second.script.slice(root.length + 1, -".args.json".length)}.go`));
  assert.equal(await runGeminiStarter(second.script, process.env, silent), 1);
  assert.equal(existsSync(second.record!), false);
});

void test("a restart that can't rename the arguments file still ends the launch as never run", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const { script } = prepare().marker;
  const blocked = context.mock.method(fsSync, "renameSync", () => { throw Object.assign(new Error("held"), { code: "EPERM" }); });
  syncBuiltinESMExports();
  context.after(() => { blocked.mock.restore(); syncBuiltinESMExports(); });
  const errors: unknown[] = [];
  assert.equal(endGeminiLaunch(script, error => errors.push(error)), "never-ran");
  assert.equal(errors.length, 1);
  assert.equal(await runGeminiStarter(script, process.env, silent), 1);
  assert.deepEqual(await readdir(root), []);
});

void test("a cancel that can't rename the arguments file still keeps the starter out", bounded, async context => {
  const { prepare } = await fixture(context);
  const launcher = prepare();
  const blocked = context.mock.method(fsPromises, "rename", () => Promise.reject(Object.assign(new Error("held"), { code: "EPERM" })));
  syncBuiltinESMExports();
  context.after(() => { blocked.mock.restore(); syncBuiltinESMExports(); });
  assert.equal(await launcher.disarm(), true);
  assert.equal(await runGeminiStarter(launcher.marker.script, process.env, silent), 1);
});

void test("the typed line quotes paths for the pane's shell, and cmd refuses what it can't quote", bounded, async context => {
  assert.equal(geminiLaunchLine("ps", ["C:\\a b\\node.exe", "it's"]), "& 'C:\\a b\\node.exe' 'it''s'");
  assert.equal(geminiLaunchLine("cmd", ["C:\\a b\\node.exe", "x"]), "\"C:\\a b\\node.exe\" \"x\"");
  for (const path of ["C:\\100%\\x", "C:\\hi!\\x"]) assert.equal(geminiLaunchLine("cmd", [path]), undefined);
  const { root } = await fixture(context);
  assert.equal(await protectGeminiLaunchRoot(root, { makePrivateDirectory: () => Promise.resolve(false) }), undefined);
  assert.equal(await protectGeminiLaunchRoot(root, { makePrivateDirectory: () => Promise.resolve(true) }), join(root, "gemini-windows"));
});

void test("retiring a launcher removes a marker folder and never a real program's folder", bounded, async context => {
  const { root } = await fixture(context);
  const [program, marker] = [join(root, "agy"), join(root, "cairn-agent-fixture")];
  await mkdir(program);
  await mkdir(marker);
  // No process has this ID, so both would be retired at once.
  retireLauncherAfterExit(join(program, "agy.exe"), 2_147_483_600);
  retireLauncherAfterExit(join(marker, "agy"), 2_147_483_600);
  while (existsSync(marker)) await new Promise(setImmediate);
  assert.ok(existsSync(program));
});

void test("a restart keeps a launch whose starter runs and ends one whose starter is gone", bounded, async context => {
  const { root } = await fixture(context);
  const claimed = async (id: string, pid: number) => {
    await writeFile(join(root, `${id}.claim-${pid}`), "");
    await writeFile(join(root, `${id}.taken`), "");
    await writeFile(join(root, `${id}.go`), "");
    return endGeminiLaunch(join(root, `${id}.args.json`));
  };
  assert.equal(await claimed("11111111-1111-1111-1111-111111111111", process.pid), undefined);
  assert.equal(await claimed("22222222-2222-2222-2222-222222222222", 2_147_483_600), "ran");
  // A starter that is gone says nothing about its agy: the record names it, and it may still run.
  await writeFile(join(root, "33333333-3333-3333-3333-333333333333.record.json"), JSON.stringify({ processId: process.pid }));
  assert.equal(await claimed("33333333-3333-3333-3333-333333333333", 2_147_483_600), undefined);
  assert.deepEqual((await readdir(root)).sort(), ["11111111-1111-1111-1111-111111111111", "33333333-3333-3333-3333-333333333333"].flatMap(id => id.startsWith("1")
    ? [`${id}.claim-${process.pid}`, `${id}.go`, `${id}.taken`]
    : [`${id}.claim-2147483600`, `${id}.go`, `${id}.record.json`, `${id}.taken`]));
});

const NOTHING = { neverRan: false, cancelled: false, args: false, taken: false, claim: false, go: false, record: false, fresh: false };
const CLAIMED = { ...NOTHING, taken: true, claim: true, go: true };

for (const { files, facts, verdict } of [
  { files: "a never-ran mark", facts: { ...NOTHING, neverRan: true, args: true }, verdict: "never-ran" },
  { files: "a cancelled arguments file", facts: { ...NOTHING, cancelled: true, taken: true }, verdict: "never-ran" },
  { files: "a young take by someone else, unclaimed", facts: { ...NOTHING, args: true, taken: true, fresh: true }, verdict: "pending" },
  { files: "an old take, unclaimed", facts: { ...NOTHING, args: true, taken: true }, verdict: "give-up" },
  { files: "a claim whose starter runs", facts: { ...CLAIMED, starter: "running" as const }, verdict: "pending" },
  { files: "a claim whose starter can't be read", facts: { ...CLAIMED, starter: "unknown" as const }, verdict: "pending" },
  { files: "a claim without .go, starter ended", facts: { ...CLAIMED, go: false, starter: "ended" as const }, verdict: "never-ran" },
  { files: "a claim with .go and no record, starter ended", facts: { ...CLAIMED, starter: "ended" as const }, verdict: "ran" },
  { files: "a record whose agy runs", facts: { ...CLAIMED, record: true, starter: "ended" as const, agent: "running" as const }, verdict: "pending" },
  { files: "a record that can't be read", facts: { ...CLAIMED, record: true, starter: "ended" as const, agent: "unknown" as const }, verdict: "pending" },
  { files: "a record whose agy ended", facts: { ...CLAIMED, record: true, starter: "ended" as const, agent: "ended" as const }, verdict: "ran" },
  { files: "no file of the launch", facts: NOTHING, verdict: "ran" },
]) {
  void test(`a launch with ${files} is ${verdict}`, bounded, () => {
    assert.equal(decideGeminiLaunch(facts), verdict);
  });
}

/** Makes the arguments file of every launch impossible to empty or remove. */
function holdArguments(context: TestContext) {
  const remove = fsSync.rmSync;
  const held = [
    context.mock.method(fsSync, "rmSync", (path: string, options?: object) => {
      if (path.endsWith(".args.json")) throw Object.assign(new Error("held"), { code: "EPERM" });
      remove(path, options);
    }),
    context.mock.method(fsSync, "truncateSync", () => { throw Object.assign(new Error("held"), { code: "EPERM" }); }),
  ];
  syncBuiltinESMExports();
  const release = () => { for (const mock of held) mock.mock.restore(); syncBuiltinESMExports(); };
  context.after(release);
  return release;
}

void test("a launch given up whose arguments file stays keeps .go and .never-ran, and the sweep removes the file", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const { script, record } = prepare().marker;
  const id = await halfClaimed(root, script);
  const later = Date.now() + 10_000;
  context.mock.method(Date, "now", () => later);
  const release = holdArguments(context);
  const errors: unknown[] = [];
  assert.equal(endGeminiLaunch(script, error => errors.push(error)), "never-ran");
  assert.ok(errors.length > 0);
  assert.deepEqual((await launchFiles(root, id)).sort(), [`${id}.args.json`, `${id}.go`, `${id}.never-ran`, `${id}.taken`]);
  // A starter that took the file before all this and wakes only now: its rename works, and `.go` is still held.
  const claim = join(root, `${id}.claim-${process.pid}`);
  await rename(script, claim);
  await assert.rejects(link(claim, join(root, `${id}.go`)), { code: "EEXIST" });
  assert.equal(existsSync(record!), false);
  await rename(claim, script);
  release();
  await expireGeminiLaunches(root, 60_000, Date.now(), assert.ifError);
  assert.deepEqual((await launchFiles(root, id)).sort(), [`${id}.go`, `${id}.never-ran`]);
});

void test("a restart after the sweep removed an untaken launch still reads it as never run", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const { script } = prepare().marker;
  await expireGeminiLaunches(root, 60_000, laterMs(), assert.ifError);
  assert.equal(existsSync(script), false);
  assert.equal(endGeminiLaunch(script), "never-ran");
});

void test("a launch whose claim failed ends without a restart, as never run", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const launcher = prepare();
  const id = await halfClaimed(root, launcher.marker.script);
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const ends: (boolean | undefined)[] = [];
  await launcher.finish(undefined, () => true, assert.ifError, ran => ends.push(ran));
  assert.deepEqual(ends, []);
  context.mock.timers.tick(60_000);
  assert.deepEqual(ends, [false]);
  assert.deepEqual(await launchFiles(root, id), []);
});

/** A launch whose rename and delete of the arguments file are both blocked, as a scanner holding it would. */
function blockRenames(context: TestContext) {
  const held = () => Object.assign(new Error("held"), { code: "EPERM" });
  const renames = [context.mock.method(fsPromises, "rename", () => Promise.reject(held())),
    context.mock.method(fsSync, "renameSync", () => { throw held(); })];
  syncBuiltinESMExports();
  context.after(() => { for (const mock of renames) mock.mock.restore(); syncBuiltinESMExports(); });
  return () => { for (const mock of renames) mock.mock.restore(); syncBuiltinESMExports(); };
}

for (const { end, finish } of [
  { end: "a cancel", finish: async (launcher: ReturnType<Awaited<ReturnType<typeof fixture>>["prepare"]>, _root: string, onError: (error: unknown) => void) => {
    assert.equal(await launcher.disarm(), true);
    await launcher.finish(undefined, () => true, onError);
  } },
  { end: "the sweep", finish: async (_launcher: unknown, root: string, onError: (error: unknown) => void) => {
    await expireGeminiLaunches(root, 60_000, laterMs(), onError);
  } },
]) {
  void test(`${end} that can neither rename nor delete the arguments file still keeps a late starter out`, bounded, async context => {
    const { root, prepare } = await fixture(context);
    const launcher = prepare();
    const unblock = blockRenames(context);
    const release = holdArguments(context);
    const removeAsync = context.mock.method(fsPromises, "rm", () => Promise.reject(Object.assign(new Error("held"), { code: "EPERM" })));
    syncBuiltinESMExports();
    const errors: unknown[] = [];
    await finish(launcher, root, error => errors.push(error));
    removeAsync.mock.restore();
    release();
    unblock();
    assert.ok(errors.length > 0);
    assert.equal(existsSync(launcher.marker.script), true);
    assert.equal(await runGeminiStarter(launcher.marker.script, process.env, silent), 1);
    assert.equal(existsSync(launcher.marker.record!), false);
  });
}

void test("a starter that claims between the two listings is seen, and its launch is left alone", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const { script } = prepare().marker;
  const id = await halfClaimed(root, script);
  const list = fsSync.readdirSync;
  let listed = 0;
  const between = context.mock.method(fsSync, "readdirSync", (path: string) => {
    const names = list(path);
    // The starter's rename lands right after the first listing.
    if (listed++ === 0) renameSync(script, join(root, `${id}.claim-${process.pid}`));
    return names;
  });
  syncBuiltinESMExports();
  context.after(() => { between.mock.restore(); syncBuiltinESMExports(); });
  assert.equal(endGeminiLaunch(script), undefined);
  assert.ok((await readdir(root)).includes(`${id}.claim-${process.pid}`));
});
