import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  AgentIdentityCache,
  readAgentIdentities,
  recordAgentIdentity,
  rewriteIdentityHints,
  recordSessionRotations,
  resolveAgentIdentitiesPath,
  without,
  type AgentIdentityRecord,
  type SessionRotation,
} from "../src/agent-identities.ts";
import { sessionRotations, stamp, stampFeedEvent } from "../src/agent-identity-binder.ts";
import { AgentProcessReader } from "../src/agent-process-reader.ts";
import { agentProcessId } from "../src/launch-readback.ts";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { withSharedPowerShell } from "@cairn/host-service";
import { readLinuxProcessClockMs, readPosixProcessStartedAtMs, type CommandRunner } from "../src/process-table.ts";
import { endWindowsProcesses, readWindowsProcessStartedAtMs } from "../src/windows-process-end.ts";
import { parseWindowsProcessTable, windowsStartTime } from "../src/process-table-rows.ts";
import {
  agentList as list, agentSnapshot as snapshot, bypassRecord, bypassStore, defaultRecord, paneProcessInfo,
  BYPASS_AGENT_ID as FIRST_ID, BYPASS_SESSION as SESSION, BYPASS_LAUNCH_PROCESS as LAUNCH_PROCESS,
} from "./support/agent-process-fixture.mts";

async function scratchStore(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-bypass-process-"));
  t.after(async () => await rm(directory, { recursive: true, force: true }));
  return resolveAgentIdentitiesPath(join(directory, "dispatch-roster.json"));
}

void test("a launch process is written once and survives a write and a read", async (t) => {
  const path = await scratchStore(t);
  assert.deepEqual(await recordAgentIdentity(path, bypassRecord(), []), { kind: "recorded" });
  const launched = { cairnAgentId: FIRST_ID, launchId: undefined, launchTerminalId: "term-1", tuple: bypassRecord().tuple };
  await rewriteIdentityHints(path, [{ ...launched, launchProcess: LAUNCH_PROCESS }]);
  await rewriteIdentityHints(path, [{ ...launched, launchProcess: { pid: 9, startedAtMs: 1 } }]);
  assert.deepEqual(await readAgentIdentities(path), { kind: "ok", records: [bypassRecord({ launchProcess: LAUNCH_PROCESS })] });
});

function runnerReturning(stdout: string, error: Error | null = null): CommandRunner & { commands: string[][] } {
  const commands: string[][] = [];
  const run: CommandRunner = (command) => {
    commands.push([command.executable, ...command.args]);
    return Promise.resolve({ error, stdout, stderr: "" });
  };
  return Object.assign(run, { commands });
}

void test("a process's start time comes from ps for that pid alone, read as UTC", async () => {
  const run = runnerReturning(" 4242     1 S    Wed Oct  7 06:30:01 2026     /usr/local/bin/claude\n");
  assert.equal(await readPosixProcessStartedAtMs({ pid: 4242, timeoutMs: 1_000, maxBufferBytes: 4_096, run }), LAUNCH_PROCESS.startedAtMs);
  assert.equal(await readLinuxProcessClockMs(() => Promise.resolve("btime 1791354599\n"), () => 2.75), LAUNCH_PROCESS.startedAtMs);
  assert.deepEqual(run.commands, [["ps", "-o", "pid=,ppid=,stat=,lstart=,comm=", "-p", "4242"]]);
});
void test("a throwing Linux uptime reader leaves the process clock unavailable", async () => {
  assert.equal(await readLinuxProcessClockMs(() => Promise.resolve("btime 1791354599\n"), () => {
    throw new Error("uptime unavailable");
  }), undefined);
});

void test("Windows reads one process's start time by its pid in the shared PowerShell session", async () => {
  const answers = [{ kind: "identity", startedAt: "2026-10-07T06:30:01.0000000Z" }, { kind: "absent" }];
  const scripts: string[] = [];
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const endDispatched = Promise.withResolvers<void>();
  let expire: (() => void) | undefined;
  stdin.on("data", (chunk: Buffer) => {
    const { script, id } = JSON.parse(chunk.toString()) as { script: string; id: number };
    if (script.includes("cairn-operation: end-pane-processes")) {
      endDispatched.resolve();
      return;
    }
    scripts.push(script);
    const answer = { status: "done", rows: [{ pid: 4242, ...answers[scripts.length - 1] }] };
    stdout.write(`cairn-task-result:${JSON.stringify({ id, exitCode: 0, stdout: `cairn-task-result:${JSON.stringify(answer)}\n`, stderr: "" })}\n`);
  });
  const transport = new EventEmitter();
  const started = await withSharedPowerShell(async () => {
    const readings = [await readWindowsProcessStartedAtMs(4242, 1_000), await readWindowsProcessStartedAtMs(4242, 1_000)];
    const ending = assert.rejects(endWindowsProcesses([LAUNCH_PROCESS], { drain: true }), /helper ran past the .* ceiling/u);
    await endDispatched.promise;
    try {
      assert.ok(expire);
      expire();
      const pending = new Promise(resolve => setImmediate(resolve, "draining"));
      assert.equal(await Promise.race([ending.then(() => "settled"), pending]), "draining");
    } finally { transport.emit("exit"); }
    await ending;
    return readings;
  }, { platform: "win32", ceiling: (_ms, fire) => { expire = fire; return () => { expire = undefined; }; }, startProcess: () =>
    Object.assign(transport, { stdin, stdout, stderr: new PassThrough(), kill: () => true }) });
  assert.deepEqual(started, [LAUNCH_PROCESS.startedAtMs, undefined], "a process that has gone has no start time");
  assert.ok(scripts.every((script) => script.includes("GetProcessById") && !script.includes("Win32_Process")));
});

void test("the agent process is the foreground group leader, never the shell", () => {
  const info = (leader: number) => ({
    shell_pid: 42,
    foreground_process_group_id: leader,
    foreground_processes: [{ pid: 42, name: "zsh" }, { pid: 4242, name: "2.1.291" }],
  });
  assert.equal(agentProcessId(info(4242)), 4242);
  assert.equal(agentProcessId(info(42)), undefined, "a shell alone leads its own group");
  assert.equal(agentProcessId(info(7)), undefined, "a leader missing from the list");
  for (const malformed of [undefined, null, "x", { foreground_process_group_id: 4242 }]) {
    assert.equal(agentProcessId(malformed), undefined, JSON.stringify(malformed));
  }
});

type Pending = { paneId: string; settle: (info: unknown) => void; fail: (error: Error) => void };

function readerWorld() {
  const pending: Pending[] = [];
  const startTimes = new Map<number, number>([[4242, LAUNCH_PROCESS.startedAtMs]]);
  const reader = new AgentProcessReader({
    readProcessInfo: (paneId) => new Promise((settle, fail) => {
      pending.push({ paneId, settle, fail });
    }),
    readStartedAtMs: (pid) => Promise.resolve(startTimes.get(pid)),
  });
  return { pending, startTimes, reader, leading: paneProcessInfo };
}

async function settled(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) {
    await Promise.resolve();
  }
}

const STORE = bypassStore();

void test("two Windows Muse launch terminals share one CIM read and verify their native birth", async () => {
  const firstBirth = "2026-12-30T05:43:13.4369460Z";
  const secondBirth = "2026-12-30T05:43:14.4369460Z";
  const rows = parseWindowsProcessTable(JSON.stringify([
    { ProcessId: 101, ParentProcessId: 1, Name: "pwsh.exe", CreationDate: "2026-12-30T05:43:01Z" },
    { ProcessId: 102, ParentProcessId: 101, Name: "Muse-bin-1.5.5-R11585.1.EXE", CreationDate: firstBirth, CommandLine: '"C:\\Program Files\\Muse\\Muse-bin-1.5.5.exe" --yolo' },
    { ProcessId: 201, ParentProcessId: 1, Name: "pwsh.exe", CreationDate: "2026-12-30T05:43:02Z" },
    { ProcessId: 202, ParentProcessId: 201, Name: "muse-bin-1.5.5-R11585.1.exe", CreationDate: secondBirth },
  ]));
  assert.ok(rows);
  let reads = 0;
  const reader = new AgentProcessReader({
    readProcessInfo: paneId => {
      const shellPid = paneId === "w1:p1" ? 101 : 201;
      return Promise.resolve({ shell_pid: shellPid, foreground_processes: [{ pid: shellPid, argv: ["pwsh.exe"] }] });
    },
    readStartedAtMs: pid => Promise.resolve(windowsStartTime(pid === 102
      ? "2026-12-30T05:43:13.4369469Z" : "2026-12-30T05:43:14.4369470Z")),
    readWindowsMuseTable: () => {
      reads += 1;
      return Promise.resolve(rows);
    },
  });
  const makeRow = (terminal: string, pane: string) => ({ ...snapshot(terminal, pane, SESSION), agent: "muse" });
  const first = makeRow("term-1", "w1:p1");
  const second = makeRow("term-2", "w2:p1");
  const record = { ...bypassRecord(), agentKind: "muse" as const };
  reader.observe(list(first, second), { kind: "ok", records: [record, { ...record, launchTerminalId: "term-2" }] }, "default", true);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  assert.deepEqual(reader.readingFor("term-1")?.process, { pid: 102, startedAtMs: windowsStartTime(firstBirth) });
  assert.equal(reader.readingFor("term-1")?.bypassLaunch, true);
  assert.equal(reader.readingFor("term-2"), undefined);
});

void test("Windows Muse keeps cached Bypass proof until a reread settles", async context => {
  let now = 0;
  context.mock.method(performance, "now", () => now);
  const startedAtMs = LAUNCH_PROCESS.startedAtMs;
  const row = { ...snapshot("term-1", "w1:p1", SESSION), agent: "muse" };
  let replacement = false;
  const requests: ReturnType<typeof Promise.withResolvers<unknown>>[] = [];
  const diagnostics: string[] = [];
  let refreshes = 0;
  const reader = new AgentProcessReader({
    readProcessInfo: () => {
      const request = Promise.withResolvers<unknown>();
      requests.push(request);
      return request.promise;
    },
    readStartedAtMs: () => Promise.resolve(startedAtMs),
    readWindowsMuseTable: () => Promise.resolve([
      { kind: "valid", pid: 1, parentPid: 0, startedAtMs: startedAtMs - 1, state: undefined, basename: "pwsh.exe" },
      { kind: "valid", pid: LAUNCH_PROCESS.pid + Number(replacement), parentPid: 1, startedAtMs, state: undefined,
        basename: "muse-bin-fixture.exe", commandLine: replacement ? "muse-bin-fixture.exe" : "muse-bin-fixture.exe --yolo" },
    ]),
    onDiagnostic: message => { diagnostics.push(message); },
  });
  const store = { kind: "ok" as const, records: [{ ...bypassRecord(), agentKind: "muse" as const }] };
  const observe = () => reader.observe(list(row), store, "default", true, () => { refreshes += 1; });
  observe();
  requests[0]!.resolve({ shell_pid: 1 });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(reader.readingFor("term-1")?.bypassLaunch, true);
  assert.equal(refreshes, 1);
  observe();
  assert.equal(requests.length, 1, "the publication list does not start another read");
  now += 2_000;
  observe();
  assert.equal(reader.readingFor("term-1")?.bypassLaunch, true, "pending reads leave the last result available");
  requests[1]!.resolve({ shell_pid: 1 });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(refreshes, 1, "an identical reading needs no refresh");
  now += 2_000;
  observe();
  replacement = true;
  requests[2]!.resolve({ shell_pid: 1 });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(reader.readingFor("term-1")?.bypassLaunch, false);
  assert.equal(refreshes, 2, "a replacement needs a refresh");
  now += 2_000;
  observe();
  requests[3]!.reject(new Error("pane unavailable"));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(reader.readingFor("term-1"), undefined);
  assert.equal(refreshes, 3, "losing a cached reading needs a refresh");
  now += 2_000;
  reader.observe(list({ ...row, pane_id: "w1:p2" }), store, "default", true);
  requests[4]!.reject(new Error("terminal moved"));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(diagnostics.length, 1, "diagnostics follow the terminal across panes");
  assert.equal(refreshes, 3, "another failed read changes nothing");
  reader.observe(list(), store, "default", true);
  observe();
  requests[5]!.reject(new Error("terminal returned"));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(diagnostics.length, 2, "a terminal that leaves can log again when it returns");
});

void test("the reader reads only bypass launch terminals, once at a time, and keeps the session it read under", async () => {
  const world = readerWorld();
  const event = list(snapshot("term-1", "w1:p1", SESSION), snapshot("term-2", "w2:p1", "other"));
  world.reader.observe(event, STORE, "default");
  world.reader.observe(event, STORE, "default");
  assert.deepEqual(world.pending.map((entry) => entry.paneId), ["w1:p1"], "one read in flight, and only the launch terminal");
  assert.equal(world.reader.readingFor("term-1"), undefined, "nothing before the read settles");
  world.pending[0]?.settle(world.leading(4242));
  await settled();
  assert.deepEqual(world.reader.readingFor("term-1"), { process: LAUNCH_PROCESS, listedSession: SESSION });

  world.reader.observe(list(snapshot("term-1", "w1:p1", "after-clear")), STORE, "default");
  assert.equal(world.pending.length, 2, "every list starts a fresh read");
  world.pending[1]?.settle(world.leading(4242));
  await settled();
  assert.deepEqual(world.reader.readingFor("term-1"), { process: LAUNCH_PROCESS, listedSession: "after-clear" });
});

void test("the reader keeps launch evidence when the same terminal also has a harness hold", async () => {
  const session = { ...bypassRecord().tuple, agent: "muse", source: "herdr:muse" };
  const record = bypassRecord({ agentKind: "muse", tuple: session, launchProcess: LAUNCH_PROCESS,
    harnessEnd: { id: "switch-fixture", phase: "pending", markedAtMs: 1, children: null,
      target: { paneId: "w1:p1", terminalId: "term-1", sessionId: SESSION, process: LAUNCH_PROCESS } } });
  const store = bypassStore([record]);
  const event = list({ ...snapshot("term-1", "w1:p1", SESSION), agent: "muse", agent_session: session });
  const reader = new AgentProcessReader({
    readProcessInfo: () => Promise.resolve({ foreground_process_group_id: 5151, foreground_processes: [{ pid: 5151, argv: ["replacement"] }] }),
    readStartedAtMs: () => Promise.resolve(2_000),
  });
  reader.observe(event, store, "default", true);
  await new Promise<void>(resolve => setImmediate(resolve));
  const reading = reader.readingFor("term-1");
  const stamped = stampFeedEvent(event, store, "default", () => reading, undefined, undefined, true);
  assert.ok(stamped.event.event === "agent.list");
  assert.equal(stamped.event.agents[0]?.permission_mode, undefined);
  assert.deepEqual(reading, { process: { pid: 5151, startedAtMs: 2_000 }, listedSession: SESSION });
  const markerOnly = bypassStore([without(record, "launchTerminalId")]);
  const held = new AgentProcessReader({
    readProcessInfo: () => Promise.resolve({ foreground_processes: [{ pid: 4242, argv: ["muse-bin-fixture"] }] }),
    readStartedAtMs: () => Promise.resolve(LAUNCH_PROCESS.startedAtMs),
  });
  held.observe(event, markerOnly, "default");
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(held.readingFor("term-1"), undefined, "Muse reads are disabled");
  held.observe(event, markerOnly, "default", true);
  await new Promise<void>(resolve => setImmediate(resolve));
  const proof = held.readingFor("term-1");
  assert.deepEqual(proof?.process, LAUNCH_PROCESS);
  assert.ok(proof?.readAtMs !== undefined && proof.readAtMs > 1);
});

void test("an unreadable Windows Muse hold keeps launch evidence without a generic read", async context => {
  let now = 0;
  context.mock.method(performance, "now", () => now);
  const row = { ...snapshot("term-1", "w1:p1", SESSION), agent: "muse",
    agent_session: { agent: "muse", source: "herdr:muse", kind: "id", value: SESSION } } as const;
  const record = bypassRecord({ agentKind: "muse" });
  let readTable = true;
  let throwRead = false;
  let calls = 0;
  const reader = new AgentProcessReader({
    readProcessInfo: () => {
      calls += 1;
      if (throwRead) return Promise.reject(new Error("pane unavailable"));
      return Promise.resolve({ shell_pid: 1, foreground_process_group_id: 2, foreground_processes: [{ pid: 2, argv: ["pwsh.exe"] }] });
    },
    readStartedAtMs: () => Promise.resolve(LAUNCH_PROCESS.startedAtMs),
    readWindowsMuseTable: () => Promise.resolve(readTable ? [
      { kind: "valid", pid: 1, parentPid: 0, startedAtMs: LAUNCH_PROCESS.startedAtMs - 1, basename: "pwsh.exe", state: undefined },
      { kind: "valid", pid: LAUNCH_PROCESS.pid, parentPid: 1, startedAtMs: LAUNCH_PROCESS.startedAtMs,
        basename: "muse-bin-fixture.exe", commandLine: "muse-bin-fixture.exe --yolo", state: undefined },
    ] : []),
  });
  reader.observe(list(row), bypassStore([record]), "default", true);
  await new Promise<void>(resolve => setImmediate(resolve));
  const launch = reader.readingFor("term-1");
  assert.deepEqual(launch, { process: LAUNCH_PROCESS, listedSession: SESSION, bypassLaunch: true });
  const held = bypassStore([{ ...record, harnessEnd: { id: "switch-fixture", phase: "pending", markedAtMs: 1, children: null,
    target: { paneId: row.pane_id, terminalId: row.terminal_id, sessionId: SESSION, process: LAUNCH_PROCESS } } }]);
  readTable = false;
  for (const fails of [false, true]) {
    throwRead = fails;
    now += 2_000;
    reader.observe(list(row), held, "default", true);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(reader.readingFor("term-1"), launch);
  }
  assert.equal(calls, 3);
});

void test("a failed or shell-led read, or a process with no start time, leaves no reading", async () => {
  const world = readerWorld();
  const event = list(snapshot("term-1", "w1:p1", SESSION));
  const outcomes: Array<(entry: Pending) => void> = [
    (entry) => entry.settle(world.leading(4242)),
    (entry) => entry.fail(new Error("pane gone")),
    (entry) => entry.settle(world.leading(4242)),
    (entry) => entry.settle(world.leading(42)),
    (entry) => entry.settle(world.leading(4242)),
    (entry) => entry.settle(world.leading(7)),
  ];
  const expected = [true, false, true, false, true, false];
  for (const [index, outcome] of outcomes.entries()) {
    world.reader.observe(event, STORE, "default");
    const entry = world.pending[index];
    assert.ok(entry !== undefined);
    outcome(entry);
    await settled();
    assert.equal(world.reader.readingFor("term-1") !== undefined, expected[index], `outcome ${String(index)}`);
  }
});

void test("the reader also reads a default launch's terminal, but never a muse record's", () => {
  const world = readerWorld();
  const store = bypassStore([
    defaultRecord(),
    bypassRecord({ cairnAgentId: "0d1c2b3a-4e5f-4061-a728-39404a5b6c7d", agentKind: "muse", launchTerminalId: "term-2" }),
  ]);
  world.reader.observe(list(snapshot("term-1", "w1:p1", SESSION), snapshot("term-2", "w2:p1", "other")), store, "default");
  assert.deepEqual(world.pending.map((entry) => entry.paneId), ["w1:p1"]);
});

const NEXT_SESSION = "8f8a9d5e-2b1c-4e3f-9a7b-6c5d4e3f2a1b";
const THIRD_SESSION = "26e470f8-3584-4d93-a139-7b1d0b704f1d";
const OTHER_ID = "0d1c2b3a-4e5f-4061-a728-39404a5b6c7d";

function tupleOf(value: string, agent = "claude") {
  return { agent, source: `herdr:${agent}`, kind: "id", value };
}

const SEEDED = (): AgentIdentityRecord => defaultRecord({ launchId: "launch-1", launchProcess: LAUNCH_PROCESS });
const ROTATION: SessionRotation = {
  cairnAgentId: FIRST_ID, fromTuple: tupleOf(SESSION), tuple: tupleOf(NEXT_SESSION),
  launchProcess: LAUNCH_PROCESS, launchTerminalId: "term-1", launchId: "launch-1", judgedSwitch: null,
};

async function seeded(t: test.TestContext, records: readonly AgentIdentityRecord[]): Promise<string> {
  const path = await scratchStore(t);
  for (const entry of records) {
    assert.deepEqual(await recordAgentIdentity(path, entry, []), { kind: "recorded" });
  }
  return path;
}

void test("a rotation writes only the tuple; a stale, pinned or conflicting update leaves the file untouched", async (t) => {
  const codex = defaultRecord({ agentKind: "codex", tuple: tupleOf(SESSION, "codex"), launchId: "launch-1", launchProcess: LAUNCH_PROCESS, codexProfileDigest: "b".repeat(64) });
  const codexRotation = { ...ROTATION, fromTuple: codex.tuple, tuple: tupleOf(NEXT_SESSION, "codex") };
  const holder = { ...SEEDED(), cairnAgentId: OTHER_ID, tuple: tupleOf(NEXT_SESSION), launchTerminalId: "term-2" };
  const skipped: ReadonlyArray<readonly [string, readonly AgentIdentityRecord[], SessionRotation]> = [
    ["record gone", [], ROTATION],
    ["relaunched since the read", [{ ...SEEDED(), launchId: "launch-2" }], ROTATION],
    ["another launch terminal", [{ ...SEEDED(), launchTerminalId: "term-2" }], ROTATION],
    ["another process", [{ ...SEEDED(), launchProcess: { pid: 9, startedAtMs: 1 } }], ROTATION],
    ["tuple already moved", [{ ...SEEDED(), tuple: tupleOf(THIRD_SESSION) }], ROTATION],
    ["profile-pinned Codex", [codex], codexRotation],
    ["new tuple held in another herdr session", [SEEDED(), { ...holder, herdrSession: "other-session" }], ROTATION],
  ];
  for (const [name, records, update] of skipped) {
    const path = await seeded(t, records);
    const before = await readFile(path, "utf8").catch(() => "");
    await recordSessionRotations(path, [update]);
    assert.equal(await readFile(path, "utf8").catch(() => ""), before, name);
  }
  const path = await seeded(t, [SEEDED()]);
  const duplicate = { ...ROTATION, cairnAgentId: OTHER_ID };
  await recordSessionRotations(path, [ROTATION, duplicate]);
  assert.deepEqual(await readAgentIdentities(path), { kind: "ok", records: [{ ...SEEDED(), tuple: tupleOf(NEXT_SESSION) }] });
});

void test("a launch-process update read before a relaunch cannot fill the relaunched record's slot", async (t) => {
  const relaunched = defaultRecord({ launchId: "launch-2" });
  const path = await seeded(t, [relaunched]);
  const stale = { cairnAgentId: FIRST_ID, launchProcess: LAUNCH_PROCESS, launchId: "launch-1", launchTerminalId: "term-1", tuple: relaunched.tuple };
  await rewriteIdentityHints(path, [stale, { ...stale, launchId: "launch-2", tuple: tupleOf(NEXT_SESSION) }]);
  assert.deepEqual(await readAgentIdentities(path), { kind: "ok", records: [relaunched] });
});

void test("an equal-length tuple rewrite is seen by the cached store read, and rotations repeat, including back to an earlier session", async (t) => {
  const path = await seeded(t, [SEEDED()]);
  const cache = new AgentIdentityCache(path, () => undefined);
  for (const session of [NEXT_SESSION, THIRD_SESSION, SESSION]) {
    const store = cache.current();
    assert.ok(store.kind === "ok");
    const agents = [snapshot("term-1", "w1:p1", session)];
    const rotations = sessionRotations(agents, store.records, () => ({ process: LAUNCH_PROCESS, listedSession: session }));
    assert.equal(rotations.length, 1, session);
    await recordSessionRotations(path, rotations);
    const after = cache.current();
    assert.ok(after.kind === "ok");
    assert.deepEqual(stamp(agents, after.records), [{ cairnAgentId: FIRST_ID, status: "bound" }], session);
  }
});

void test("one process across lists: the read starts, a later list queues the write, the list after it binds, and no Bypass mark leaks", async (t) => {
  const path = await seeded(t, [defaultRecord({ launchId: "launch-1" })]);
  const cache = new AgentIdentityCache(path, () => undefined);
  const world = readerWorld();
  async function nextList(session: string) {
    const event = list(snapshot("term-1", "w1:p1", session));
    const store = cache.current();
    world.reader.observe(event, store, "default");
    const stamped = stampFeedEvent(event, store, "default", (terminal) => world.reader.readingFor(terminal));
    await rewriteIdentityHints(path, stamped.launchProcesses);
    await recordSessionRotations(path, stamped.sessionRotations);
    world.pending[world.pending.length - 1]?.settle(world.leading(4242));
    await settled();
    const listed = stamped.event.event === "agent.list" ? stamped.event.agents[0] : undefined;
    return { id: listed?.cairn_agent_id, mode: listed?.permission_mode, rotations: stamped.sessionRotations.length };
  }
  assert.deepEqual(await nextList(SESSION), { id: FIRST_ID, mode: undefined, rotations: 0 });
  assert.deepEqual(await nextList(SESSION), { id: FIRST_ID, mode: undefined, rotations: 0 });
  assert.deepEqual(await nextList(NEXT_SESSION), { id: null, mode: undefined, rotations: 0 }, "the reading predates the new session");
  assert.deepEqual(await nextList(NEXT_SESSION), { id: null, mode: undefined, rotations: 1 }, "this list queues the write");
  assert.deepEqual(await nextList(NEXT_SESSION), { id: FIRST_ID, mode: undefined, rotations: 0 }, "the next list binds");
});
