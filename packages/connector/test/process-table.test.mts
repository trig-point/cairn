import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  parsePosixProcessTable,
  parseWindowsProcessTable,
  processTablePlatformFor,
  processTablePowerShell,
  readProcessTable,
  type CommandRunner,
} from "../src/process-table.ts";
import { systemPowerShell } from "@cairn/host-service";
import { withEmptyPath } from "../../../test-support/empty-path.mts";

const macFixture = readFileSync(new URL("./fixtures/process-table-mac.txt", import.meta.url), "utf8");
const windowsFixture = readFileSync(new URL("./fixtures/process-table-windows.json", import.meta.url), "utf8");

function runnerReturning(result: Awaited<ReturnType<CommandRunner>>): CommandRunner {
  return () => Promise.resolve(result);
}

function commandError(message: string, fields: Readonly<{ code?: unknown; killed?: boolean }>): Error {
  return Object.assign(new Error(message), fields);
}

void test("the Mac table captured with the exact command parses every row with a readable pid and parent", () => {
  const rows = parsePosixProcessTable(macFixture);
  assert.ok(rows !== undefined);
  assert.equal(rows.length, macFixture.trim().split("\n").length);
  assert.ok(rows.every((row) => row.pid !== undefined && row.parentPid !== undefined));
  // launchd's parent is 0, which is readable but not a valid identity; it is never in a pane's tree.
  const unread = rows.filter((row) => row.kind === "unread");
  assert.deepEqual(unread.map((row) => row.pid), [1]);
  const warp = rows.find((row) => row.pid === 575);
  assert.equal(warp?.kind, "valid");
  assert.equal(warp?.kind === "valid" ? warp.basename : undefined, "CloudflareWARP");
  const zombie = rows.find((row) => row.pid === 16057);
  assert.equal(zombie?.kind === "valid" ? zombie.state : undefined, "Z");
  assert.equal(zombie?.kind === "valid" ? zombie.startedAtMs : undefined, Date.UTC(2026, 8, 24, 14, 35, 51));
});

void test("the Windows table captured with the exact command parses every row as a valid identity", () => {
  const rows = parseWindowsProcessTable(windowsFixture);
  assert.ok(rows !== undefined);
  assert.equal(rows.length, 409);
  assert.ok(rows.every((row) => row.kind === "valid"));
  const idle = rows.find((row) => row.pid === 0);
  assert.deepEqual(idle, {
    kind: "valid",
    pid: 0,
    parentPid: 0,
    startedAtMs: (Date.UTC(2026, 8, 27, 18, 23, 56) * 1_000 + 95_132) / 1_000,
    state: undefined,
    basename: "System Idle Process",
  });
});

void test("a single-digit day is padded by ps and still reads as five start-time tokens", () => {
  const rows = parsePosixProcessTable("  42     7 S+   Fri Sep  4 03:02:01 2026     /bin/zsh\n");
  assert.deepEqual(rows, [{
    kind: "valid",
    pid: 42,
    parentPid: 7,
    startedAtMs: Date.UTC(2026, 8, 4, 3, 2, 1),
    state: "S+",
    basename: "zsh",
  }]);
});

void test("output with no row at all is not a table", () => {
  assert.equal(parsePosixProcessTable("\n  \n"), undefined);
  assert.equal(parseWindowsProcessTable("{\"ProcessId\":4}"), undefined);
  assert.equal(parseWindowsProcessTable("[{\"ProcessId\":4"), undefined);
});

void test("a Windows row reads its round-trip UTC start and keeps an unreadable one as unread", () => {
  const rows = parseWindowsProcessTable(JSON.stringify([
    { ProcessId: 0, ParentProcessId: 0, Name: "System Idle Process", CreationDate: null },
    { ProcessId: 28600, ParentProcessId: 4412, Name: "powershell.exe", CreationDate: "2026-09-27T21:10:33.4567891Z" },
    { ProcessId: "45816", ParentProcessId: 28600, Name: "claude.exe", CreationDate: "2026-09-27T21:10:34.0000000Z" },
    "not a row",
  ]));
  assert.ok(rows !== undefined);
  assert.deepEqual(rows.map((row) => [row.kind, row.pid, row.parentPid]), [
    ["unread", 0, 0],
    ["valid", 28600, 4412],
    ["unread", undefined, 28600],
    ["unread", undefined, undefined],
  ]);
  const shell = rows[1];
  assert.equal(shell?.kind === "valid" ? shell.startedAtMs : undefined, (Date.UTC(2026, 8, 27, 21, 10, 33) * 1_000 + 456_789) / 1_000);
});

void test("a read that hit its timeout or output limit fails and is never parsed as a short table", async () => {
  const partial = macFixture.slice(0, 400);
  const timedOut = await readProcessTable({
    platform: "posix",
    timeoutMs: 100,
    maxBufferBytes: 1_000,
    run: runnerReturning({ error: commandError("killed", { killed: true }), stdout: partial, stderr: "" }),
  });
  assert.deepEqual([timedOut.kind, timedOut.kind === "failed" ? timedOut.reason : undefined], ["failed", "timeout"]);
  const cut = await readProcessTable({
    platform: "posix",
    timeoutMs: 100,
    maxBufferBytes: 1_000,
    run: runnerReturning({
      error: commandError("stdout maxBuffer length exceeded", { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }),
      stdout: partial,
      stderr: "",
    }),
  });
  assert.deepEqual([cut.kind, cut.kind === "failed" ? cut.reason : undefined], ["failed", "max-buffer"]);
  const exited = await readProcessTable({
    platform: "windows",
    timeoutMs: 100,
    maxBufferBytes: 1_000,
    run: runnerReturning({ error: commandError("exit 1", { code: 1 }), stdout: "[]", stderr: "access denied" }),
  });
  assert.deepEqual([exited.kind, exited.kind === "failed" ? exited.reason : undefined], ["failed", "exit"]);
  const missing = await readProcessTable({
    platform: "posix",
    timeoutMs: 100,
    maxBufferBytes: 1_000,
    run: runnerReturning({ error: commandError("spawn ps ENOENT", { code: "ENOENT" }), stdout: "", stderr: "" }),
  });
  assert.deepEqual([missing.kind, missing.kind === "failed" ? missing.reason : undefined], ["failed", "spawn"]);
  const garbled = await readProcessTable({
    platform: "windows",
    timeoutMs: 100,
    maxBufferBytes: 1_000,
    run: runnerReturning({ error: null, stdout: "not json", stderr: "" }),
  });
  assert.deepEqual([garbled.kind, garbled.kind === "failed" ? garbled.reason : undefined], ["failed", "unparsed"]);
});

void test("the real table command runs on this machine and parses", { skip: processTablePlatformFor(process.platform) !== "posix" }, async () => {
  const read = await readProcessTable({ platform: "posix", timeoutMs: 10_000, maxBufferBytes: 8 * 1024 * 1024 });
  assert.equal(read.kind, "ok");
  assert.ok(read.kind === "ok" && read.rows.some((row) => row.pid === process.pid && row.kind === "valid"));
});

void test("the Windows process table is read from the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  await withEmptyPath(context);
  const read = await readProcessTable({ platform: "windows", timeoutMs: 120_000, maxBufferBytes: 64 * 1024 * 1024 });
  assert.equal(read.kind === "failed" ? `${read.reason}: ${read.detail}` : read.kind, "ok");
  assert.ok(read.kind === "ok" && read.rows.some((row) => row.pid === process.pid));
});

void test("the Windows process table read fails without starting PowerShell when the Windows system directory is unknown", { skip: process.platform !== "win32" }, async (context) => {
  const systemRoot = process.env.SystemRoot;
  context.after(() => {
    if (systemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = systemRoot;
  });
  delete process.env.SystemRoot;
  const read = await readProcessTable({ platform: "windows", timeoutMs: 120_000, maxBufferBytes: 64 * 1024 * 1024 });
  assert.deepEqual(read.kind === "failed" ? read.detail : read.kind, "Windows system directory unavailable");
});

void test("the process table's own PowerShell path is the one host-service resolves, with and without a Windows system directory", (context) => {
  assert.equal(processTablePowerShell(), systemPowerShell());
  const systemRoot = process.env.SystemRoot;
  context.after(() => {
    if (systemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = systemRoot;
  });
  delete process.env.SystemRoot;
  const outcome = (resolve: () => string): string => { try { return resolve(); } catch (error) { return `threw ${String(error)}`; } };
  assert.equal(outcome(processTablePowerShell), outcome(systemPowerShell));
});
