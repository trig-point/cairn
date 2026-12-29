import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, open, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import test from "node:test";

import { CONNECTOR_TEST_HANG_CEILING_MILLISECONDS as timeoutMs } from "./support/await-with-deadline.mts";
import { geminiPresenceFolder, readHeldConversations, readLockHeld } from "../src/gemini-lock.ts";
import { windowsStartTime } from "../src/process-table-rows.ts";

const FIRST = "02c4728f-ed12-48d3-a594-12a7e4beaf48";
const SECOND = "7d3f1a20-0c9e-4b7a-9d51-3f2a8c6e1b04";

void test("the Windows batch normalizes paths and distinguishes incomplete readings from empty ones", async () => {
  const pids = [11, 12, 13, 14, 15, 16, 17];
  const started = "2026-12-29T16:00:00.1234567Z";
  const options = { platform: "win32" as const, geminiHome: "C:\\agy-test" };
  const read = await readHeldConversations([...pids, 11], { ...options, windowsReader: async (due, folder) => {
    assert.deepEqual(due, pids);
    const first = win32.join(folder, FIRST + ".lock");
    const second = win32.join(folder, SECOND + ".lock");
    return { answer: { rows: [
      { Pid: 11, Started: started, Paths: [first.toUpperCase(), win32.join(folder.toUpperCase(), FIRST + ".lock"), win32.join(folder, "nested", SECOND + ".lock")] },
      { Pid: 12, Started: started, Paths: [first, second] },
      { Pid: 13, Started: started, Paths: [] },
      { Pid: 14, Started: null, Paths: [first] },
      { Pid: 16, Started: started, Paths: [null] },
      { Pid: 17, Started: started, Paths: [first] }, { Pid: 17, Started: started, Paths: [first] },
    ] } };
  } });
  assert.deepEqual(pids.map(pid => read.get(pid)), [
    { conversation: FIRST, startedAtMs: windowsStartTime(started) }, "unknown", "none", "unknown", "unknown", "unknown", "unknown",
  ]);
  const failed = await readHeldConversations([11], { ...options, windowsReader: async () => ({ failure: { step: "presence", message: "expired" } }) });
  const skipped = await readHeldConversations([11], { ...options, windowsReader: async () => "skipped" });
  assert.deepEqual([failed.get(11), skipped.get(11)], ["unknown", "skipped"]);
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
  const holds = `exec 3<"$0"; echo $$; exec /bin/sleep 120`;
  const script = `/bin/sh -c '${holds}' "$0" & pid=$!; read go; kill -STOP $pid; until /bin/ps -o state= -p $pid | /usr/bin/grep -q T; do :; done; echo stopped; wait`;
  const shell = spawn("/bin/sh", ["-c", script, file], { stdio: ["pipe", "pipe", "ignore"] });
  const closed = once(shell, "close", { signal: AbortSignal.timeout(timeoutMs) });
  const said = async () => String((await once(shell.stdout, "data", { signal: AbortSignal.timeout(timeoutMs) }))[0]).trim();
  let holder: number | undefined;
  try {
    holder = Number(await said());
    assert.equal(await readLockHeld(FIRST, { geminiHome, timeoutMs }), true);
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
