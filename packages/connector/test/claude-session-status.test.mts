import { fakeSource as fakeFiles, type FakeSource } from "./fake-claude-session-source.mts";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { withSharedPowerShell } from "@cairn/host-service";
import type { RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";

import {
  ClaudeSessionStatusReader,
  claudeSessionFileSource,
  claudeSessionStatusReaderFor,
  parseClaudeSessionFile,
  procStartMicroseconds,
  resolveSessionsDirectory,
  type ClaudeSessionFileSource,
  type SessionFileSystem,
} from "../src/claude-session-status.ts";
import { parsePosixProcessTable, parseWindowsProcessTable } from "../src/process-table.ts";

// Claude Code 2.1.292's own session file, captured on the Mac on 2026-10-07 and scrubbed to the
// five fields the reader may parse.
const CAPTURED_TEXT = readFileSync(new URL("fixtures/claude-session-file-mac.json", import.meta.url), "utf8");
const CAPTURED = JSON.parse(CAPTURED_TEXT) as Readonly<{
  pid: number;
  sessionId: string;
  procStart: string;
  status: string;
  statusUpdatedAt: number;
}>;
const CAPTURED_FILE = `${CAPTURED.pid}.json`;
// `ps -o lstart=` under TZ=UTC printed the captured procStart; this is the same instant.
const CAPTURED_STARTED_AT_MS = Date.UTC(2026, 9, 7, 15, 7, 3);

function fileText(changes: Readonly<Record<string, unknown>> = {}): string {
  return JSON.stringify({ ...CAPTURED, ...changes });
}

/** The captured process, running. */
function fakeSource(
  files: Readonly<Record<string, string>>,
  startedAtByPid: Map<number, number> | "unreadable" = new Map([[CAPTURED.pid, CAPTURED_STARTED_AT_MS]]),
  listing: "ok" | "fails" = "ok",
): FakeSource {
  return fakeFiles(files, startedAtByPid, listing);
}

function claudeAgent(sessionId: string | undefined, paneId = "w1:p1"): RawAgentSnapshot {
  return {
    terminal_id: `term-${paneId}`,
    agent_status: "done",
    agent: "claude",
    pane_id: paneId,
    workspace_id: "w1",
    ...(sessionId === undefined
      ? {}
      : { agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: sessionId } }),
  };
}

function listOf(...agents: RawAgentSnapshot[]): RawFeedEvent {
  return { event: "agent.list", agents };
}

function stampsOf(event: RawFeedEvent): (string | undefined)[] {
  assert.equal(event.event, "agent.list");
  return event.event === "agent.list" ? event.agents.map((agent) => agent.claude_session_status) : [];
}

/** One list starts a fresh read; the list after it carries what that read found. */
async function stampAfterRead(reader: ClaudeSessionStatusReader, list: RawFeedEvent): Promise<(string | undefined)[]> {
  await reader.settled();
  reader.apply(list);
  await reader.settled();
  return stampsOf(reader.apply(list));
}

void test("the captured file parses to its six fields and nothing else", () => {
  const withExtras = fileText({ cwd: "/somewhere/private", messagingSocketPath: "/tmp/cc-socks/1.sock", name: "lane" });
  assert.deepEqual(parseClaudeSessionFile(CAPTURED_FILE, withExtras), {
    pid: 69223,
    startedAt: 1791385624200,
    sessionId: "88da7fb0-deae-48f4-b825-84330a299c75",
    procStart: "Wed Oct  7 15:07:03 2026",
    status: "idle",
    statusUpdatedAt: 1791386245471,
  });
});

void test("each status in the set is stamped as the file says it", async () => {
  for (const status of ["busy", "shell", "idle", "waiting"]) {
    const reader = new ClaudeSessionStatusReader({ source: fakeSource({ [CAPTURED_FILE]: fileText({ status }) }) });
    assert.deepEqual(await stampAfterRead(reader, listOf(claudeAgent(CAPTURED.sessionId))), [status]);
  }
});

void test("only pid-named json files are opened, never the key files beside them", async () => {
  const source = fakeSource({
    [CAPTURED_FILE]: fileText(),
    [`${CAPTURED.pid}.0f3a.key`]: "secret",
    "notes.json": "{}",
    "0.json": "{}",
    "69223.json.tmp": "{}",
  });
  const reader = new ClaudeSessionStatusReader({ source });
  await stampAfterRead(reader, listOf(claudeAgent(CAPTURED.sessionId)));
  assert.deepEqual([...new Set(source.opened)], [CAPTURED_FILE]);
});

void test("sessions by process leave out a file whose process start could not be read", async () => {
  const other = CAPTURED.pid + 1;
  const files = { [CAPTURED_FILE]: fileText(), [`${other}.json`]: fileText({ pid: other }) };
  const source = fakeSource(files);
  const readProcessStartTimes = () => Promise.resolve(new Map<number, number | "unread">([[CAPTURED.pid, CAPTURED_STARTED_AT_MS], [other, "unread"]]));
  const reader = new ClaudeSessionStatusReader({ source: { ...source, readProcessStartTimes } });
  assert.deepEqual([...await reader.sessionsByProcess()], [[CAPTURED.pid, CAPTURED.sessionId]]);
});

void test("a live Claude agent with no file reads unread", async () => {
  const reader = new ClaudeSessionStatusReader({ source: fakeSource({}) });
  assert.deepEqual(await stampAfterRead(reader, listOf(claudeAgent(CAPTURED.sessionId))), ["unread"]);
});

void test("a file whose process is gone is stale and ignored", async () => {
  const reader = new ClaudeSessionStatusReader({
    source: fakeSource({ [CAPTURED_FILE]: fileText({ status: "shell" }) }, new Map()),
  });
  assert.deepEqual(await stampAfterRead(reader, listOf(claudeAgent(CAPTURED.sessionId))), ["unread"]);
});

void test("a file whose pid now belongs to a later process is stale and ignored", async () => {
  const reused = new Map([[CAPTURED.pid, CAPTURED_STARTED_AT_MS + 60_000]]);
  const reader = new ClaudeSessionStatusReader({
    source: fakeSource({ [CAPTURED_FILE]: fileText({ status: "shell" }) }, reused),
  });
  assert.deepEqual(await stampAfterRead(reader, listOf(claudeAgent(CAPTURED.sessionId))), ["unread"]);
});

void test("a stale file beside a live one for the same session does not make it ambiguous", async () => {
  const stalePid = CAPTURED.pid + 1;
  const reader = new ClaudeSessionStatusReader({
    source: fakeSource({
      [CAPTURED_FILE]: fileText({ status: "shell" }),
      [`${stalePid}.json`]: fileText({ pid: stalePid, status: "idle" }),
    }),
  });
  assert.deepEqual(await stampAfterRead(reader, listOf(claudeAgent(CAPTURED.sessionId))), ["shell"]);
});

void test("a later read replaces the earlier reading", async () => {
  const files = Object.create(null) as Record<string, string>;
  files[CAPTURED_FILE] = fileText({ status: "shell" });
  const reader = new ClaudeSessionStatusReader({ source: fakeSource(files) });
  const list = listOf(claudeAgent(CAPTURED.sessionId));
  assert.deepEqual(await stampAfterRead(reader, list), ["shell"]);
  files[CAPTURED_FILE] = fileText({ status: "idle" });
  assert.deepEqual(await stampAfterRead(reader, list), ["idle"]);
});

function productionSource(claudeHome: string, fileSystem?: SessionFileSystem): ClaudeSessionFileSource {
  const sessionsDirectory = resolveSessionsDirectory(claudeHome);
  assert.ok(sessionsDirectory !== undefined, "the sessions directory did not resolve");
  return claudeSessionFileSource({
    sessionsDirectory,
    platform: "posix",
    processTableTimeoutMs: 1_000,
    processTableMaxBufferBytes: 1_048_576,
    ...(fileSystem === undefined ? {} : { fileSystem }),
  });
}

/** The real file system, recording every path the source opens. */
function recordingFileSystem(opened: string[]): SessionFileSystem {
  return {
    lstat: async (path) => await lstat(path, { bigint: true }),
    open: async (path, flags) => {
      opened.push(path);
      return await open(path, flags);
    },
  };
}

function withClaudeHome(body: (claudeHome: string, sessionsDirectory: string) => Promise<void>): Promise<void> {
  const claudeHome = mkdtempSync(join(tmpdir(), "claude-home-"));
  const sessionsDirectory = join(claudeHome, "sessions");
  mkdirSync(sessionsDirectory);
  return body(claudeHome, sessionsDirectory).finally(() => rmSync(claudeHome, { recursive: true, force: true }));
}

void test("Linux Claude sessions use the live process start ticks", { skip: process.platform !== "linux" }, async () => {
  await withClaudeHome(async (claudeHome, sessionsDirectory) => {
    const stat = readFileSync("/proc/self/stat", "utf8");
    const startTicks = stat.slice(stat.lastIndexOf(") ") + 2).split(/\s+/u)[19];
    assert.ok(startTicks !== undefined && /^\d+$/u.test(startTicks));
    const file = join(sessionsDirectory, `${process.pid}.json`);
    writeFileSync(file, fileText({ pid: process.pid, procStart: startTicks }));
    const reader = claudeSessionStatusReaderFor({
      claudeHome,
      platform: process.platform,
      processTableTimeoutMs: 1_000,
      processTableMaxBufferBytes: 1_048_576,
      heartbeatIntervalMs: 1_000,
    });
    assert.ok(reader);
    const list = listOf(claudeAgent(CAPTURED.sessionId));
    assert.deepEqual(await stampAfterRead(reader, list), ["idle"]);

    writeFileSync(file, fileText({ pid: process.pid, procStart: String(BigInt(startTicks) + 1n) }));
    assert.deepEqual(await stampAfterRead(reader, list), ["unread"]);
    await reader.settled();
  });
});

void test("Linux Claude identity handles fake proc stat records on any platform", async () => {
  await withClaudeHome(async (claudeHome, sessionsDirectory) => {
    const startTicks = "16166092";
    writeFileSync(join(sessionsDirectory, CAPTURED_FILE), fileText({ procStart: startTicks }));
    const statRecord = (ticks: string) =>
      `${CAPTURED.pid} (claude ) worker) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 ${ticks} 23`;
    const missing = Object.assign(new Error("process exited"), { code: "ENOENT" });
    const denied = Object.assign(new Error("access denied"), { code: "EACCES" });
    let stat: string | Error = statRecord(startTicks);
    const reader = claudeSessionStatusReaderFor({
      claudeHome,
      platform: "linux",
      processTableTimeoutMs: 1_000,
      processTableMaxBufferBytes: 1_048_576,
      heartbeatIntervalMs: 1_000,
      readProcStat: (pid) => {
        assert.equal(pid, CAPTURED.pid);
        return stat instanceof Error ? Promise.reject(stat) : Promise.resolve(stat);
      },
    });
    assert.ok(reader);
    const list = listOf(claudeAgent(CAPTURED.sessionId));
    assert.deepEqual(await stampAfterRead(reader, list), ["idle"]);
    for (const unread of ["", statRecord("invalid"), denied, missing]) {
      stat = unread;
      assert.deepEqual(await stampAfterRead(reader, list), ["unread"]);
      stat = statRecord(startTicks);
      assert.deepEqual(await stampAfterRead(reader, list), ["idle"]);
    }
    stat = statRecord("16166093");
    assert.deepEqual(await stampAfterRead(reader, list), ["unread"]);
    await reader.settled();
  });
});

void test("a regular session file is opened once and read", async () => {
  await withClaudeHome(async (claudeHome, sessionsDirectory) => {
    writeFileSync(join(sessionsDirectory, CAPTURED_FILE), CAPTURED_TEXT);
    const opened: string[] = [];
    const source = productionSource(claudeHome, recordingFileSystem(opened));
    assert.equal(await source.readFile(CAPTURED_FILE), CAPTURED_TEXT);
    assert.deepEqual(opened, [join(sessionsDirectory, CAPTURED_FILE)]);
  });
});

void test("a matched pid that dies is dropped, and the same pid reused by a later process stays stale", async () => {
  const startedAtByPid = new Map([[CAPTURED.pid, CAPTURED_STARTED_AT_MS]]);
  const reader = new ClaudeSessionStatusReader({
    source: fakeSource({ [CAPTURED_FILE]: fileText({ status: "shell" }) }, startedAtByPid),
  });
  const list = listOf(claudeAgent(CAPTURED.sessionId));
  assert.deepEqual(await stampAfterRead(reader, list), ["shell"]);
  startedAtByPid.delete(CAPTURED.pid);
  assert.deepEqual(await stampAfterRead(reader, list), ["unread"]);
  startedAtByPid.set(CAPTURED.pid, CAPTURED_STARTED_AT_MS + 5_000);
  assert.deepEqual(await stampAfterRead(reader, list), ["unread"]);
});

// The Windows machine's own file and the CIM row for its process, captured 2026-10-07: Windows Claude writes
// the creation FILETIME (100 ns ticks), and CIM reports the same instant to the microsecond.
const WINDOWS_TEXT = readFileSync(new URL("fixtures/claude-session-file-windows.json", import.meta.url), "utf8");
const WINDOWS_ROWS = parseWindowsProcessTable(
  readFileSync(new URL("fixtures/cim-process-row-windows-claude.json", import.meta.url), "utf8"),
);

void test("a Windows procStart matches the CIM creation time of its own process", async () => {
  const windowsFile = JSON.parse(WINDOWS_TEXT) as { pid: number; sessionId: string };
  const row = WINDOWS_ROWS?.[0];
  assert.ok(row?.kind === "valid");
  const reader = new ClaudeSessionStatusReader({
    source: fakeSource({ [`${windowsFile.pid}.json`]: WINDOWS_TEXT.replace('"idle"', '"shell"') }, new Map([[row.pid, row.startedAtMs]])),
  });
  assert.deepEqual(await stampAfterRead(reader, listOf(claudeAgent(windowsFile.sessionId))), ["shell"]);
});

const CAPTURED_WINDOWS_START = "134357835976146014";

void test("Windows session files use one shared lookup for unchecked PIDs and retry denied identities", async () => {
  const windowsFile = (pid: number, sessionId: string) => fileText({ pid, sessionId, procStart: CAPTURED_WINDOWS_START });
  const files = fakeSource({
    "33352.json": windowsFile(33352, "matched"),
    "33353.json": windowsFile(33353, "denied"),
    "33354.json": windowsFile(33354, "reused"),
    "33355.json": windowsFile(33355, "denied"),
  });
  const scripts: string[] = [];
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const identity = (pid: number, start: string) => ({ pid, kind: "identity", startedAt: `2026-10-06T18:06:37.${start}Z` });
  stdin.on("data", (chunk: Buffer) => {
    const { script, id } = JSON.parse(chunk.toString()) as { script: string; id: number };
    scripts.push(script);
    const rows = scripts.length === 1
      ? [identity(33352, "6146014"), { pid: 33353, kind: "unread", reason: "access-denied" }, identity(33354, "6146020"), identity(33355, "6146014")]
      : [{ pid: 33353, kind: "absent" }];
    const answer = { status: "done", rows };
    const output = { id, exitCode: 0, stdout: `cairn-task-result:${JSON.stringify(answer)}\n`, stderr: "" };
    stdout.write(`cairn-task-result:${JSON.stringify(output)}\n`);
  });
  let starts = 0;
  await withSharedPowerShell(async () => {
    const { readProcessStartTimes } = claudeSessionFileSource({
      sessionsDirectory: { path: "", ino: 0n, dev: 0n }, platform: "windows", processTableTimeoutMs: 2000, processTableMaxBufferBytes: 1,
    });
    const reader = new ClaudeSessionStatusReader({ source: { ...files, readProcessStartTimes, isAlive: () => true } });
    const agents = listOf(claudeAgent("matched"), claudeAgent("denied"), claudeAgent("reused"));
    assert.deepEqual(await stampAfterRead(reader, agents), ["idle", "unread", "unread"]);
    await reader.settled();
    assert.deepEqual(stampsOf(reader.apply(agents)), ["idle", "idle", "unread"]);
    await reader.settled();
  }, {
    platform: "win32",
    startProcess: () => {
      starts += 1;
      const transport = new EventEmitter();
      return Object.assign(transport, { stdin, stdout, stderr: new PassThrough(), kill: () => transport.emit("exit") });
    },
  });
  assert.equal(starts, 1);
  assert.equal(scripts.length, 3);
  assert.match(scripts[0] ?? "", /ConvertFrom-Json '\[33352,33353,33354,33355\]'/u);
  assert.equal(scripts[2], scripts[1]);
  assert.match(scripts[1] ?? "", /ConvertFrom-Json '\[33353\]'/u);
});

void test("both recorded formats read as whole microseconds since 1970", () => {
  assert.equal(procStartMicroseconds(CAPTURED_WINDOWS_START), Date.UTC(2026, 9, 6, 18, 6, 37, 614) * 1000 + 601);
  assert.equal(procStartMicroseconds(CAPTURED.procStart), CAPTURED_STARTED_AT_MS * 1000);
  const posixRow = parsePosixProcessTable(`${CAPTURED.pid} 1 Ss ${CAPTURED.procStart} claude\n`)?.[0];
  assert.ok(posixRow?.kind === "valid");
  assert.equal(posixRow.startedAtMs * 1000, procStartMicroseconds(CAPTURED.procStart));
  assert.equal(procStartMicroseconds("yesterday"), undefined);
});

void test("a sessions folder made after the connector started is read from then on, and one that cannot be used is unread", async () => {
  const claudeHome = mkdtempSync(join(tmpdir(), "claude-home-late-"));
  try {
    assert.ok(claudeSessionStatusReaderFor({ claudeHome, platform: "darwin", processTableTimeoutMs: 1_000, processTableMaxBufferBytes: 1_048_576,
      heartbeatIntervalMs: 1_000 }), "no reader without the folder");
    const source = claudeSessionFileSource({ sessionsDirectory: { claudeHome }, platform: "posix", processTableTimeoutMs: 1_000,
      processTableMaxBufferBytes: 1_048_576 });
    const reader = new ClaudeSessionStatusReader({ source: { ...source, isAlive: () => true,
      readProcessStartTimes: () => Promise.resolve(new Map([[CAPTURED.pid, CAPTURED_STARTED_AT_MS]])) } });
    // No folder: no Claude has run here.
    assert.deepEqual([await reader.liveSessions(), (await reader.sessionsByProcess()).size], [new Set(), 0]);
    const folder = join(claudeHome, "sessions");
    writeFileSync(folder, "");
    assert.deepEqual([await reader.liveSessions(), (await reader.sessionsByProcess()).size], [undefined, 0]);
    rmSync(folder);
    mkdirSync(folder);
    writeFileSync(join(folder, CAPTURED_FILE), fileText({}));
    assert.deepEqual([...await reader.sessionsByProcess()], [[CAPTURED.pid, CAPTURED.sessionId]]);
    rmSync(folder, { recursive: true });
    mkdirSync(folder);
    assert.equal(await reader.liveSessions(), undefined, "another folder in its place is not read");
  } finally {
    rmSync(claudeHome, { recursive: true, force: true });
  }
});
