import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import test from "node:test";

import { CONNECTOR_TEST_HANG_CEILING_MILLISECONDS as timeoutMs } from "./support/await-with-deadline.mts";
import { geminiPresenceFolder, readHeldConversations, readLockHeld } from "../src/gemini-lock.ts";
import { windowsStartTime, type ProcessTableRow } from "../src/process-table-rows.ts";

const FIRST = "02c4728f-ed12-48d3-a594-12a7e4beaf48";
const SECOND = "7d3f1a20-0c9e-4b7a-9d51-3f2a8c6e1b04";
const SIDE = "00000000-0000-7cda-aa3f-e63167cfef5d";

void test("Windows Muse confirms every pane and classifies main, side-only, and ambiguous locks", {
  skip: process.platform !== "win32",
}, async context => {
  const home = await mkdtemp(join(tmpdir(), "muse-windows-locks-"));
  context.after(async () => await rm(home, { recursive: true, force: true }));
  const sessions = join(home, "sessions", "2026", "12", "30");
  for (const id of [FIRST, SECOND, SIDE]) {
    const folder = join(sessions, id);
    await mkdir(folder, { recursive: true });
    const stream = { kind: "session", id: id.toUpperCase() };
    const records = id === SIDE ? [
      { stream, sequence: 1, record_type: "session.fork.created" },
      { stream, sequence: 2, record_type: "session.side.started", payload: { side_lane: { kind: "side", closed: true } } },
    ] : [{ stream, sequence: 6, record_type: "event", payload_type: "session.started" }];
    await writeFile(join(folder, "session.jsonl"), ["{malformed", ...records.map(record => JSON.stringify(record)), ""].join("\n"));
  }
  const frontBirth = "2026-12-30T05:43:13.4369460Z";
  const childBirth = "2026-12-30T05:43:14.4369460Z";
  const rows: ProcessTableRow[] = [
    { pid: 11, parentPid: 10, kind: "valid", basename: "muse-bin-1.5.5-R11585.1.exe", startedAtMs: windowsStartTime(frontBirth)!, state: undefined },
    { pid: 12, parentPid: 11, kind: "valid", basename: "muse-bin-1.5.5-R11585.1.exe", startedAtMs: windowsStartTime(childBirth)!, state: undefined },
  ];
  rows.push({ pid: 21, parentPid: 20, kind: "valid", basename: "muse-bin-1.5.5.exe",
    startedAtMs: windowsStartTime(frontBirth)!, state: undefined });
  const read = async (before: readonly string[], after = before, childPresent = true) => {
    let calls = 0;
    const result = await readHeldConversations([11], { platform: "win32", windowsMuse: { home, rows, refreshRows: () => Promise.resolve(rows) },
      windowsReader: () => Promise.resolve({ answer: { rows: [
        { Pid: 11, Started: "2026-12-30T05:43:13.4369469Z", Paths: [] },
        ...(childPresent ? [{ Pid: 12, Started: "2026-12-30T05:43:14.4369461Z",
          Paths: (calls++ === 0 ? before : after).map(id => join(sessions, id, ".session.lock")) }] : []),
      ] } }),
    });
    return { lock: result.get(11), calls };
  };
  let passes = 0;
  const both = await readHeldConversations([11, 21], { platform: "win32", windowsMuse: { home, rows, refreshRows: () => Promise.resolve(rows) },
    windowsReader: () => Promise.resolve({ answer: { rows: [
      { Pid: 11, Started: frontBirth, Paths: [join(sessions, FIRST.toUpperCase(), ".SESSION.LOCK")] },
      { Pid: 12, Started: childBirth, Paths: [] },
      { Pid: 21, Started: frontBirth, Paths: passes++ === 0 ? [] : [join(sessions, SECOND, ".session.lock")] },
    ] } }),
  });
  const born = { startedAtMs: windowsStartTime(frontBirth) };
  assert.deepEqual(both.get(21), { ...born, kind: "unreadable", reason: "changed" }, "the second scan must also confirm initially empty panes");
  assert.deepEqual(both.get(11), { ...born, kind: "bound", conversation: FIRST }, "the header can follow a malformed line and use uppercase IDs");
  assert.deepEqual(await read([FIRST, SIDE]), { calls: 2, lock: { ...born, kind: "bound", conversation: FIRST } });
  assert.deepEqual(await read([SIDE]), { calls: 2, lock: { ...born, kind: "unreadable", reason: "ambiguous" } });
  assert.deepEqual(await read([FIRST, SECOND]), { calls: 2, lock: { ...born, kind: "unreadable", reason: "ambiguous" } });
  assert.deepEqual(await read([]), { calls: 2, lock: { ...born, kind: "none" } });
  assert.deepEqual(await read([], [FIRST]), { calls: 2, lock: { ...born, kind: "unreadable", reason: "changed" } });
  assert.deepEqual(await read([FIRST], [SECOND]), { calls: 2, lock: { ...born, kind: "unreadable", reason: "changed" } });
  assert.deepEqual(await read([FIRST], [FIRST], false), { calls: 0, lock: { ...born, kind: "unreadable", reason: "presence" } });
  await writeFile(join(sessions, FIRST, "session.jsonl"), "{}\n");
  assert.deepEqual(await read([FIRST]), { calls: 2, lock: { ...born, kind: "unreadable", reason: "header" } });
});

void test("Windows Muse rechecks descendants before confirming an empty pane", async () => {
  const home = "C:\\muse-test";
  const started = "2026-12-30T05:43:13.4369460Z";
  const childStarted = "2026-12-30T05:43:14.4369460Z";
  const front = { pid: 11, parentPid: 10, kind: "valid" as const, basename: "muse-bin-1.5.5.exe",
    startedAtMs: windowsStartTime(started)!, state: undefined };
  const child = { ...front, pid: 12, parentPid: 11, startedAtMs: windowsStartTime(childStarted)! };
  const scanned: number[][] = [];
  const windowsMuse = { home, rows: [front], refreshRows: () => Promise.resolve([front, child]) };
  const result = await readHeldConversations([11], { platform: "win32", windowsMuse,
    windowsReader: (pids, folder) => {
      scanned.push([...pids]);
      const paths = win32.join(folder, "2026", "12", "30", FIRST, ".session.lock");
      const rows = [{ Pid: 11, Started: started, Paths: [] as string[] }];
      if (pids.includes(12)) rows.push({ Pid: 12, Started: childStarted, Paths: [paths] });
      return Promise.resolve({ answer: { rows } });
    },
  });
  assert.deepEqual(result.get(11), { kind: "unreadable", reason: "changed", startedAtMs: front.startedAtMs });
  assert.deepEqual(scanned, [[11], [11, 12]]);
  const backwards = { ...child, startedAtMs: front.startedAtMs - 1 };
  const reversed = await readHeldConversations([11], { platform: "win32",
    windowsMuse: { home, rows: [front, backwards], refreshRows: () => Promise.resolve([front, backwards]) },
    windowsReader: () => Promise.resolve({ answer: { rows: [{ Pid: 11, Started: started, Paths: [] }] } }),
  });
  assert.deepEqual(reversed.get(11), { kind: "unreadable", reason: "clock" },
    "a child with a backwards birth cannot prove an empty pane");
});

void test("the Windows batch normalizes paths and distinguishes incomplete readings from empty ones", async () => {
  const pids = [11, 12, 13, 14, 15, 16, 17];
  const started = "2026-12-29T16:00:00.1234567Z";
  const options = { platform: "win32" as const, geminiHome: "C:\\agy-test" };
  const read = await readHeldConversations([...pids, 11], { ...options, windowsReader: (due, folder) => {
    assert.deepEqual(due, pids);
    const first = win32.join(folder, FIRST + ".lock");
    const second = win32.join(folder, SECOND + ".lock");
    return Promise.resolve({ answer: { rows: [
      { Pid: 11, Started: started, Paths: [first, first.toUpperCase(), win32.join(folder, "nested", SECOND + ".lock")] },
      { Pid: 12, Started: started, Paths: [first, second] },
      { Pid: 13, Started: started, Paths: [] },
      { Pid: 14, Started: null, Paths: [first] },
      { Pid: 16, Started: started, Paths: [null] },
      { Pid: 17, Started: started, Paths: [first] }, { Pid: 17, Started: started, Paths: [first] },
    ] } });
  } });
  assert.deepEqual(pids.map(pid => read.get(pid)), [
    { conversation: FIRST, startedAtMs: windowsStartTime(started) }, "unknown", "none", "unknown", "unknown", "unknown", "unknown",
  ]);
  const failed = await readHeldConversations([11], { ...options, windowsReader: () => Promise.resolve({ failure: { step: "presence", message: "expired" } }) });
  const skipped = await readHeldConversations([11], { ...options, windowsReader: () => Promise.resolve("skipped") });
  assert.deepEqual([failed.get(11), skipped.get(11)], ["unknown", "skipped"]);
});

void test("Windows presence accepts singleton PowerShell fields and preserves the conversation ID case", async () => {
  const conversation = FIRST.toUpperCase();
  const started = "2026-12-29T16:00:00.1234567Z";
  const read = await readHeldConversations([11], {
    platform: "win32", geminiHome: "C:\\agy-test",
    windowsReader: (_pids, folder) => Promise.resolve({
      answer: { rows: { Pid: 11, Started: started, Paths: win32.join(folder.toUpperCase(), conversation + ".LOCK") } },
    }),
  });
  assert.deepEqual(read.get(11), { conversation, startedAtMs: windowsStartTime(started) });
});

void test("the held conversation is the lock an agy keeps open, never a lock file left on disk", {
  skip: process.platform === "win32",
}, async () => {
  const geminiHome = await mkdtemp(join(tmpdir(), "gemini-lock-"));
  const folder = geminiPresenceFolder(geminiHome);
  const read = async () => (await readHeldConversations([process.pid], { geminiHome, timeoutMs })).get(process.pid);
  try {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, `${FIRST}.lock`), "");
    await writeFile(join(folder, `${SECOND}.lock`), "");
    assert.equal(await read(), "none");
    const first = await open(join(folder, `${FIRST}.lock`), "r");
    try {
      assert.deepEqual(await read(), { conversation: FIRST });
      const second = await open(join(folder, `${SECOND}.lock`), "r");
      try {
        assert.equal(await read(), "unknown", "two locks name no conversation");
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
    }
  } finally {
    await rm(geminiHome, { recursive: true, force: true });
  }
});

void test("a reading that fails is unknown, not an empty pane", { skip: process.platform === "win32", timeout: timeoutMs }, async () => {
  const root = await mkdtemp(join(tmpdir(), "gemini-lock-failed-"));
  try {
    const missing = join(root, "missing");
    for (const options of [{ platform: "darwin" as const, lsofPath: missing }, { platform: "linux" as const, procRoot: missing }]) {
      assert.equal((await readHeldConversations([42], options)).get(42), "unknown", options.platform);
    }
    // One process gone leaves the reading of the other.
    const fd = join(root, "7", "fd");
    await mkdir(fd, { recursive: true });
    await symlink(join(geminiPresenceFolder(root), `${FIRST}.lock`), join(fd, "3"));
    const read = await readHeldConversations([7, 8], { platform: "linux", procRoot: root, geminiHome: root });
    assert.deepEqual([read.get(7), read.get(8)], [{ conversation: FIRST }, "unknown"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test("a conversation is held while any process has its lock open, and a failed reading is not an answer", {
  skip: process.platform === "win32",
}, async () => {
  const geminiHome = await mkdtemp(join(tmpdir(), "gemini-held-"));
  try {
    assert.equal(await readLockHeld(FIRST, { geminiHome, timeoutMs }), false, "no lock file");
    await mkdir(geminiPresenceFolder(geminiHome), { recursive: true });
    const file = join(geminiPresenceFolder(geminiHome), `${FIRST}.lock`);
    await writeFile(file, "");
    assert.equal(await readLockHeld(FIRST, { geminiHome, timeoutMs }), false, "a file nobody holds");
    const held = await open(file, "r");
    try {
      assert.equal(await readLockHeld(FIRST, { geminiHome, timeoutMs }), true);
    } finally {
      await held.close();
    }
    assert.equal(await readLockHeld(FIRST, { geminiHome, platform: "darwin", lsofPath: join(geminiHome, "missing") }), undefined);
  } finally {
    await rm(geminiHome, { recursive: true, force: true });
  }
});

void test("a process that hides its open files is passed over unless it is an agy", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async () => {
  const geminiHome = await mkdtemp(join(tmpdir(), "gemini-hidden-"));
  const procRoot = join(geminiHome, "proc");
  const hidden = join(procRoot, "7", "fd");
  try {
    await mkdir(geminiPresenceFolder(geminiHome), { recursive: true });
    await writeFile(join(geminiPresenceFolder(geminiHome), `${FIRST}.lock`), "");
    await mkdir(hidden, { recursive: true });
    await chmod(hidden, 0o000);
    for (const [name, held] of [["sd-pam", false], ["agy", undefined]] as const) {
      await writeFile(join(procRoot, "7", "comm"), `${name}\n`);
      assert.equal(await readLockHeld(FIRST, { geminiHome, platform: "linux", procRoot }), held, name);
    }
    // No comm file, as when the process ends between the refusal and the reading of its name.
    await rm(join(procRoot, "7", "comm"));
    assert.equal(await readLockHeld(FIRST, { geminiHome, platform: "linux", procRoot }), false, "ended while read");
    await mkdir(join(procRoot, "8", "fd"), { recursive: true });
    await symlink(await realpath(join(geminiPresenceFolder(geminiHome), `${FIRST}.lock`)), join(procRoot, "8", "fd", "3"));
    await writeFile(join(procRoot, "8", "status"), "PPid:\t1\n");
    assert.equal(await readLockHeld(FIRST, { geminiHome, platform: "linux", procRoot }), true, "the search goes on");
  } finally {
    await chmod(hidden, 0o700);
    await rm(geminiHome, { recursive: true, force: true });
  }
});

void test("another process holding the lock counts, also while it is stopped", { skip: process.platform === "win32" }, async () => {
  const geminiHome = await mkdtemp(join(tmpdir(), "gemini-held-other-"));
  const file = join(geminiPresenceFolder(geminiHome), `${FIRST}.lock`);
  await mkdir(geminiPresenceFolder(geminiHome), { recursive: true });
  await writeFile(file, "");
  // A grandchild, because the reading leaves out the caller's own children. The shell stops it when told and says
  // "stopped" once the system shows it so, since a signal is delivered after kill returns.
  const conversations = { folder: geminiPresenceFolder(geminiHome), ending: ".json", program: /^muse-bin-/u };
  const registry = join(conversations.folder, `${FIRST}.json`);
  await writeFile(registry, "{}");
  const holds = `exec 3<"$0" 4<"$1"; echo $$; exec /bin/sleep 120`;
  const script = `/bin/sh -c '${holds}' "$0" "$1" & pid=$!; read go || exit; kill -STOP $pid || exit; until /bin/ps -o state= -p $pid | /usr/bin/grep -q T; do kill -0 $pid || exit; done; echo stopped; wait`;
  const shell = spawn("/bin/sh", ["-c", script, file, registry], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  shell.stdin.on("error", (error) => shell.emit("error", error));
  const closed = once(shell, "close", { signal: AbortSignal.timeout(timeoutMs) });
  const said = async () => String((await once(shell.stdout, "data", { signal: AbortSignal.timeout(timeoutMs) }))[0]).trim();
  let holder: number | undefined;
  try {
    holder = Number(await said());
    assert.equal(await readLockHeld(FIRST, { geminiHome, timeoutMs }), true);
    if (process.platform === "darwin") {
      assert.ok(shell.pid);
      const held = await readHeldConversations([shell.pid], { conversations, includeDescendants: true, timeoutMs });
      assert.deepEqual(held.get(shell.pid), { conversation: FIRST, holderPids: [holder] });
    }
    shell.stdin.write("stop\n");
    assert.equal(await said(), "stopped");
    assert.equal(await readLockHeld(FIRST, { geminiHome, timeoutMs }), true, "stopped");
  } finally {
    if (holder !== undefined) process.kill(holder, "SIGKILL");
    shell.stdin.end();
    await closed;
    await rm(geminiHome, { recursive: true, force: true });
  }
});

const foreground = 70;
const child = 71;
const unrelated = 72;
const foreign = 73;

async function museTree(context: test.TestContext, onDiagnostic?: () => void) {
  const root = await mkdtemp(join(tmpdir(), "muse-proc-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const folder = await realpath(root);
  const procRoot = join(folder, "proc");
  const uid = process.geteuid?.() ?? 501;
  for (const [pid, parent, owner] of [[foreground, 1, uid], [child, foreground, uid],
    [unrelated, 1, uid], [foreign, foreground, uid + 1]]) {
    const processFolder = join(procRoot, String(pid));
    await mkdir(join(processFolder, "fd"), { recursive: true });
    await writeFile(join(processFolder, "status"), `PPid:\t${parent}\nUid:\t${owner}\t${owner}\t${owner}\t${owner}\n`);
  }
  const diagnostics: string[] = [];
  const options = { platform: "linux" as const, procRoot, includeDescendants: true,
    conversations: { folder, ending: ".json", program: /^muse-bin-/u },
    onDiagnostic: (message: string) => { diagnostics.push(message); onDiagnostic?.(); } };
  const hold = (pid: number, id: string) => symlink(join(folder, `${id}.json`), join(procRoot, String(pid), "fd", "3"));
  const read = async () => (await readHeldConversations([foreground], options)).get(foreground);
  return { procRoot, diagnostics, hold, read };
}

void test("a foreground Muse inherits its same-user child's held registry file", { skip: process.platform === "win32", timeout: timeoutMs }, async context => {
  const { hold, read } = await museTree(context);
  await hold(child, FIRST);
  assert.deepEqual(await read(), { conversation: FIRST, holderPids: [child] });
});

void test("distinct registry files in a Muse subtree make the conversation unknown", { skip: process.platform === "win32", timeout: timeoutMs }, async context => {
  const { hold, read } = await museTree(context);
  await hold(foreground, FIRST);
  await hold(child, SECOND);
  assert.equal(await read(), "unknown");
});

void test("unrelated and other-user registry holders are outside a Muse subtree", { skip: process.platform === "win32", timeout: timeoutMs }, async context => {
  const { hold, read } = await museTree(context);
  await hold(unrelated, FIRST);
  await hold(foreign, SECOND);
  assert.equal(await read(), "none");
});

void test("a malformed process tree makes the Muse conversation unknown and logs a diagnostic", { skip: process.platform === "win32", timeout: timeoutMs }, async context => {
  const { procRoot, read, diagnostics } = await museTree(context);
  await writeFile(join(procRoot, String(child), "status"), "PPid:\t70broken\n");
  assert.equal(await read(), "unknown");
  assert.deepEqual(diagnostics, ["Muse process tree not read."]);
});

void test("an unreadable Muse descendant makes a completed file scan unknown", { skip: process.platform === "win32", timeout: timeoutMs }, async context => {
  const { procRoot, read, diagnostics } = await museTree(context);
  await rm(join(procRoot, String(child), "fd"), { recursive: true });
  assert.equal(await read(), "unknown");
  assert.ok(diagnostics.includes("Muse process files not read."));
});

void test("a Muse child that exits during the file scan does not hide the held conversation", { skip: process.platform === "win32", timeout: timeoutMs }, async context => {
  const fixture = await museTree(context, () => {
    rmSync(join(fixture.procRoot, String(child)), { recursive: true, force: true });
  });
  const { procRoot, hold, read } = fixture;
  await hold(foreground, FIRST);
  await rm(join(procRoot, String(child), "fd"), { recursive: true });
  assert.deepEqual(await read(), { conversation: FIRST, holderPids: [foreground] });
});
