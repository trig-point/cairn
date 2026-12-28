#!/usr/bin/env node
/* eslint-disable @typescript-eslint/require-await -- stubs return promises to match the async dependencies they replace */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { constants, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { GuestError, errorTail, macBaseHashes, macBoot, macGate, macLocked, macProof, macReset, macReportOut, macTaskIn, parseResult, powershell, powershellScript, psQuote, taskName,
  windowsGate, windowsProof, windowsRecordBase, windowsStart, windowsTaskIn, checkFacts, windowsReset, windowsCarryIn, windowsCarryOut, windowsRunnerReady,
  parseManifest, parseGuestConfig, checkpointOption, main, LOCK_OWNER_GRACE_MS, LOCK_RETRY_MS, LOCK_TIMEOUT_MS, RUNNER_READY_ATTEMPTS, windowsOps, fileStore, macCarry, isGitHubLogin,
  type CarryEntry, type CarryStore, type MacHost, type Result, type WindowsFacts, type WindowsOps } from "../support/install-guests.mts";

const DEAD_PID = 2_147_483_646;
const LOCK_ID = "5e086b3f-3109-4fb0-9391-95dca6ed68eb";
const LEGACY_LOCK = `${DEAD_PID}:${LOCK_ID}`;
const STARTED_AT = "2026-12-15T00:00:00.000Z";
const deadPid = () => { throw Object.assign(new Error("process is gone"), { code: "ESRCH" }); };
const noLockWait = () => assert.fail("unexpected lock wait");
const noLockWork = () => assert.fail("unexpected critical-section entry");
const runningTart = "me /Volumes/Cairn Guests/distribution/tart.app/Contents/MacOS/tart run guest-run\n";

const lockHost = (processes = () => runningTart): Pick<MacHost, "run" | "owner"> => ({
  owner: "me",
  run: async (program) => {
    assert.equal(program, "/bin/ps");
    return { code: 0, stdout: processes(), stderr: "" };
  },
});

function steppedLockClock() {
  const step = LOCK_TIMEOUT_MS / 8;
  let time = Date.parse(STARTED_AT) - step;
  return {
    now: () => { time += step; return time; },
    lastRead: () => time,
  };
}

function macLockFixture(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "mac-install-lock-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, lock: join(root, "install-guests.lock") };
}

void test("Mac lock immediately reclaims dead legacy and JSON owners", async (context) => {
  for (const owner of [LEGACY_LOCK, JSON.stringify({ pid: DEAD_PID, startedAt: STARTED_AT, id: LOCK_ID })]) {
    const { root, lock } = macLockFixture(context);
    const clock = steppedLockClock();
    writeFileSync(lock, owner);
    const probe = (pid: number) => { assert.equal(pid, DEAD_PID); deadPid(); };
    assert.equal(await macLocked(async () => {
      const recorded = JSON.parse(readFileSync(lock, "utf8")) as { pid: number; startedAt: string; id: string };
      assert.equal(recorded.pid, process.pid);
      assert.equal(recorded.startedAt, new Date(clock.lastRead()).toISOString());
      assert.notEqual(recorded.id, LOCK_ID);
      return true;
    }, { root, probe, host: lockHost(), wait: noLockWait, now: clock.now }), true);
    assert.deepEqual(readdirSync(root), []);
  }
});

void test("Mac lock waits for an orphaned Tart clone and reclaims the lock once it exits", async (context) => {
  const { root, lock } = macLockFixture(context);
  writeFileSync(lock, LEGACY_LOCK);
  let orphan = "me /Volumes/Cairn Guests/distribution/tart.app/Contents/MacOS/tart clone guest-base guest-run\n";
  assert.equal(await macLocked(async () => {
    assert.equal(orphan, "");
    assert.equal((JSON.parse(readFileSync(lock, "utf8")) as { pid: number }).pid, process.pid);
    return true;
  }, {
    root, probe: deadPid, host: lockHost(() => runningTart + orphan),
    wait: async () => {
      assert.equal(readFileSync(lock, "utf8"), LEGACY_LOCK);
      orphan = "";
    },
  }), true);
  assert.deepEqual(readdirSync(root), []);
});

void test("Mac lock preserves a dead owner's lock when an orphaned Tart process outlasts the deadline", async (context) => {
  const { root, lock } = macLockFixture(context);
  writeFileSync(lock, LEGACY_LOCK);
  let time = 0;
  await assert.rejects(macLocked(noLockWork, {
    root, probe: deadPid, host: lockHost(() => "me tart stop guest-run\n"), now: () => time,
    wait: async () => {
      assert.equal(readFileSync(lock, "utf8"), LEGACY_LOCK);
      time = LOCK_TIMEOUT_MS;
    },
  }), /Guest operation locked/u);
  assert.equal(readFileSync(lock, "utf8"), LEGACY_LOCK);
});

void test("Mac lock waits when ps fails or returns no process list", async (context) => {
  for (const result of [{ code: 1, stdout: runningTart, stderr: "ps failed" }, { code: 0, stdout: " \n", stderr: "" }]) {
    const { root, lock } = macLockFixture(context);
    writeFileSync(lock, LEGACY_LOCK);
    const clock = steppedLockClock();
    let waits = 0;
    await assert.rejects(macLocked(noLockWork, {
      root, probe: deadPid, now: () => clock.now() + waits * LOCK_TIMEOUT_MS,
      host: { owner: "me", run: async () => result },
      wait: async (milliseconds) => {
        assert.equal(milliseconds, LOCK_RETRY_MS);
        assert.equal(readFileSync(lock, "utf8"), LEGACY_LOCK);
        waits++;
      },
    }), { constructor: GuestError, message: /Guest operation locked/u });
    assert.equal(waits, 1);
    assert.equal(readFileSync(lock, "utf8"), LEGACY_LOCK);
  }
});

void test("Mac lock reclaims past another account's Tart command", async (context) => {
  const { root, lock } = macLockFixture(context);
  writeFileSync(lock, LEGACY_LOCK);
  assert.equal(await macLocked(async () => true, {
    root, probe: deadPid, host: lockHost(() => "other /usr/local/bin/tart clone guest-base guest-run\n"),
    now: steppedLockClock().now, wait: noLockWait,
  }), true);
  assert.deepEqual(readdirSync(root), []);
});

void test("Mac lock ignores Tart paths passed as arguments to other commands", async (context) => {
  const { root, lock } = macLockFixture(context);
  writeFileSync(lock, LEGACY_LOCK);
  assert.equal(await macLocked(async () => true, {
    root, probe: deadPid,
    host: lockHost(() => "me cat /tmp/tart\nme /bin/cat /Volumes/Cairn Guests/distribution/tart.app/Contents/MacOS/tart\n"),
    now: steppedLockClock().now, wait: noLockWait,
  }), true);
  assert.deepEqual(readdirSync(root), []);
});

void test("Mac lock refuses a directory without waiting for an owner write", async (context) => {
  const { root, lock } = macLockFixture(context);
  mkdirSync(lock);
  await assert.rejects(macLocked(noLockWork, { root, wait: noLockWait }), {
    constructor: GuestError, message: /lock is not a regular file/u,
  });
  assert.deepEqual(readdirSync(root), ["install-guests.lock"]);
});

void test("Mac lock refuses a symlink swapped in before the no-follow open", { skip: !constants.O_NOFOLLOW }, async (context) => {
  const { root, lock } = macLockFixture(context);
  const target = join(root, "target");
  writeFileSync(lock, LEGACY_LOCK);
  writeFileSync(target, LEGACY_LOCK);
  const open = fs.openSync;
  const swapBeforeOpen = context.mock.method(fs, "openSync", (path: string, flags: string | number, mode?: number) => {
    if (path === lock && typeof flags === "number") {
      renameSync(lock, `${lock}.old`);
      symlinkSync(target, lock);
    }
    return open(path, flags, mode);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(macLocked(noLockWork, { root, wait: noLockWait }), (error: unknown) => {
      assert.ok(error instanceof GuestError);
      assert.match(error.message, /lock is not a regular file/u);
      assert.equal((error.cause as NodeJS.ErrnoException).code, "ELOOP");
      return true;
    });
  } finally {
    swapBeforeOpen.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(lstatSync(lock).isSymbolicLink(), true);
  assert.equal(readFileSync(target, "utf8"), LEGACY_LOCK);
});

void test("Mac lock wraps EACCES from opening the owner and leaves it in place", async (context) => {
  const { root, lock } = macLockFixture(context);
  writeFileSync(lock, LEGACY_LOCK);
  const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const open = fs.openSync;
  const denyInspection = context.mock.method(fs, "openSync", (path: string, flags: string | number, mode?: number) => {
    if (path === lock && typeof flags === "number") throw denied;
    return open(path, flags, mode);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(macLocked(noLockWork, { root, wait: noLockWait }), {
      constructor: GuestError, message: /Cannot inspect guest operation lock.*EACCES/u, cause: denied,
    });
  } finally {
    denyInspection.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(lock, "utf8"), LEGACY_LOCK);
});

void test("Mac lock reads the owner from the same file as the snapshot timestamp", async (context) => {
  const { root, lock } = macLockFixture(context);
  writeFileSync(lock, `${process.pid}:${LOCK_ID}`);
  const modified = new Date(STARTED_AT);
  utimesSync(lock, modified, modified);
  const read = fs.readFileSync;
  let replaced = false;
  const replaceOnRead = context.mock.method(fs, "readFileSync", (file: string | number, encoding: BufferEncoding) => {
    if (!replaced) {
      replaced = true;
      renameSync(lock, `${lock}.old`);
      writeFileSync(lock, "", { flag: "wx" });
    }
    return read(file, encoding);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await macLocked(async () => true, {
      root, now: () => modified.getTime() + LOCK_OWNER_GRACE_MS,
      wait: async () => { assert.equal(read(lock, "utf8"), ""); rmSync(lock); },
    }), true);
  } finally {
    replaceOnRead.mock.restore();
    syncBuiltinESMExports();
  }
});

void test("Mac lock waits for live and EPERM owners and preserves them on timeout", async (context) => {
  for (const code of [undefined, "EPERM"]) {
    const { root, lock } = macLockFixture(context);
    writeFileSync(lock, LEGACY_LOCK);
    let time = 0;
    let probes = 0;
    await assert.rejects(macLocked(noLockWork, {
      root, now: () => time,
      probe: (pid) => {
        assert.equal(pid, DEAD_PID);
        probes++;
        if (code) throw Object.assign(new Error("permission denied"), { code });
      },
      wait: async () => {
        assert.equal(readFileSync(lock, "utf8"), LEGACY_LOCK);
        time = LOCK_TIMEOUT_MS;
      },
    }), /Guest operation locked/u);
    assert.equal(probes, 1);
    assert.equal(readFileSync(lock, "utf8"), LEGACY_LOCK);
  }
});

void test("Mac lock waits during owner writes and then refuses a persistently unreadable owner", async (context) => {
  const invalidPid = JSON.stringify({ pid: -DEAD_PID, startedAt: STARTED_AT, id: LOCK_ID });
  for (const owner of ["", `${DEAD_PID}:`, `{"pid":${DEAD_PID}`, invalidPid]) {
    const { root, lock } = macLockFixture(context);
    const modified = new Date(STARTED_AT);
    writeFileSync(lock, owner);
    utimesSync(lock, modified, modified);
    let time = modified.getTime() + LOCK_OWNER_GRACE_MS - 1;
    let waits = 0;
    await assert.rejects(macLocked(noLockWork, {
      root, now: () => time,
      probe: () => assert.fail("unreadable owner must not be probed"),
      wait: async () => {
        assert.equal(++waits, 1);
        assert.equal(readFileSync(lock, "utf8"), owner);
        time++;
      },
    }), /lock owner is unreadable/u);
    assert.equal(waits, 1);
    assert.equal(readFileSync(lock, "utf8"), owner);
  }
});

void test("Mac lock propagates an unexpected liveness error without changing the lock", async (context) => {
  const { root, lock } = macLockFixture(context);
  writeFileSync(lock, LEGACY_LOCK);
  const probeError = Object.assign(new Error("liveness check failed"), { code: "EIO" });
  await assert.rejects(macLocked(noLockWork, {
    root, probe: () => { throw probeError; }, wait: noLockWait,
  }), probeError);
  assert.equal(readFileSync(lock, "utf8"), LEGACY_LOCK);
});

void test("Mac lock revalidates the stale file after probing its owner", async (context) => {
  const { root, lock } = macLockFixture(context);
  writeFileSync(lock, LEGACY_LOCK);
  const replacement = `${process.pid}:${LOCK_ID}`;
  const waits: string[] = [];
  const probe = (pid: number) => {
    if (pid !== DEAD_PID) return;
    if (readFileSync(lock, "utf8") === LEGACY_LOCK) {
      rmSync(lock);
      writeFileSync(lock, replacement, { flag: "wx" });
    }
    deadPid();
  };
  const stopWaiting = new Error("stop waiting");
  await assert.rejects(macLocked(noLockWork, {
    root, probe, host: lockHost(),
    wait: async () => { waits.push(readFileSync(lock, "utf8")); throw stopWaiting; },
  }), stopWaiting);
  assert.deepEqual(waits, [replacement]);
});

void test("Mac lock serializes racing reclaimers and clears an abandoned recovery marker", async (context) => {
  const { root, lock } = macLockFixture(context);
  const orphanPid = DEAD_PID + 1;
  writeFileSync(lock, LEGACY_LOCK);
  writeFileSync(`${lock}.reclaim-${orphanPid}-${LOCK_ID}`, "");
  const liveClaim = `${lock}.reclaim-${process.pid}-${LOCK_ID}`;
  writeFileSync(liveClaim, "");
  const firstEntered = Promise.withResolvers<void>();
  const firstRelease = Promise.withResolvers<void>();
  const retry = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const secondWaitStarted = Promise.withResolvers<void>();
  const secondWaited = Promise.withResolvers<void>();
  const events: string[] = [];
  let waits = 0;
  const second = macLocked(async () => { events.push("second entered"); return true; }, {
    root, host: lockHost(), now: steppedLockClock().now,
    probe: (pid) => { if (pid !== process.pid) deadPid(); },
    wait: () => {
      const next = retry[waits++];
      assert.ok(next, "second reclaimer should wait at most twice");
      if (waits === 1) secondWaitStarted.resolve();
      if (waits === 2) secondWaited.resolve();
      return next.promise;
    },
  });
  await Promise.race([secondWaitStarted.promise, second]);
  assert.equal(waits, 1);
  assert.equal(readFileSync(lock, "utf8"), LEGACY_LOCK);
  rmSync(liveClaim);
  const first = macLocked(async () => {
    events.push("first entered");
    firstEntered.resolve();
    await firstRelease.promise;
    events.push("first left");
    return true;
  }, {
    root, host: lockHost(), wait: noLockWait, now: steppedLockClock().now,
    probe: (pid) => {
      assert.ok(pid === DEAD_PID || pid === orphanPid);
      deadPid();
    },
  });
  await Promise.race([firstEntered.promise, first]);
  assert.deepEqual(events, ["first entered"]);
  retry[0]!.resolve();
  await Promise.race([secondWaited.promise, second]);
  assert.equal(waits, 2);
  assert.deepEqual(events, ["first entered"]);
  firstRelease.resolve();
  assert.equal(await first, true);
  retry[1]!.resolve();
  assert.equal(await second, true);
  assert.deepEqual(events, ["first entered", "first left", "second entered"]);
  assert.deepEqual(readdirSync(root), []);
});

void test("Mac lock release preserves changed, replaced and missing files when work fails", async (context) => {
  for (const scenario of ["changed", "missing", "owned"]) {
    const { root, lock } = macLockFixture(context);
    const workError = new Error("work failed");
    await assert.rejects(macLocked(async () => {
      if (scenario === "changed") writeFileSync(lock, LEGACY_LOCK);
      if (scenario === "missing") rmSync(lock);
      throw workError;
    }, { root, wait: noLockWait }), workError);
    if (scenario === "changed") assert.equal(readFileSync(lock, "utf8"), LEGACY_LOCK);
    else assert.deepEqual(readdirSync(root), []);
  }
});

void test("Mac lock release preserves a replacement inode with identical owner contents", async (context) => {
  const { root, lock } = macLockFixture(context);
  let owner = "";
  assert.equal(await macLocked(async () => {
    owner = readFileSync(lock, "utf8");
    renameSync(lock, `${lock}.old`);
    writeFileSync(lock, owner, { flag: "wx" });
    assert.notEqual(lstatSync(lock, { bigint: true }).ino, lstatSync(`${lock}.old`, { bigint: true }).ino);
    return true;
  }, { root, wait: noLockWait }), true);
  assert.equal(readFileSync(lock, "utf8"), owner);
});

type Options = { driftFrom?: number; running?: number; otherTart?: boolean; freePercent?: string; diskKb?: string; baseDrifts?: boolean; markerSticks?: boolean;
  writeFails?: boolean; checkExit?: number; stopFails?: boolean; noIp?: boolean; badConfig?: boolean; extraBundle?: string; extraBundles?: string[]; report?: string; list?: unknown };
type Guest = { running: boolean; files: Set<string> };
function macHost(options: Options = {}) {
  const guests = new Map<string, Guest>([["mac-base", { running: false, files: new Set() }]]);
  for (let index = 0; index < (options.running ?? 0); index++) guests.set(`busy-${index}`, { running: true, files: new Set() });
  if (options.extraBundle) guests.set(options.extraBundle, { running: false, files: new Set() });
  for (const name of options.extraBundles ?? []) guests.set(name, { running: false, files: new Set() });
  const lines: string[] = [];
  const deleted: string[] = [];
  const killed: number[] = [];
  let hashReads = 0;
  const ok = (stdout = ""): Result => ({ code: 0, stdout, stderr: "" });
  const host: MacHost = {
    tart: "tart", root: "/root", owner: "me", say: (line) => { lines.push(line); },
    listBundles: () => [...guests.keys()], wait: () => Promise.resolve(), now: () => new Date(0),
    readConfig: (bundle) => (options.badConfig && bundle !== "mac-base" ? "{not json" : '{"os":"darwin"}'),
    launch: (args) => { guests.get(args.at(-1)!)!.running = true; return Promise.resolve(7); },
    kill: (pid) => { killed.push(pid); },
    run: (program, args, input) => Promise.resolve(answer(program, args, input)),
    hashFiles: () => {
      hashReads++;
      const drifted = options.baseDrifts ? hashReads % 2 === 0 : hashReads >= (options.driftFrom ?? Infinity);
      return Promise.resolve(`${drifted ? "b" : "a"}\nc`);
    },
  };
  function answer(program: string, args: readonly string[], input?: string | Buffer): Result {
    if (program === "/bin/ps") return ok(`root /sbin/launchd\n${options.otherTart ? "root /usr/local/bin/tart run other-run\n" : ""}${[...guests.values()].filter(guest => guest.running).map(() => "me tart run guest-run\nme /root/tart exec guest-run /usr/bin/true\n").join("")}`);
    if (program === "/usr/bin/memory_pressure") return ok(`System-wide memory free percentage: ${options.freePercent ?? "90"}%`);
    if (program === "/usr/sbin/sysctl") return ok(String(32 * 1073741824));
    if (program === "/bin/df") return ok(`Filesystem 1024-blocks Used Available\n/dev/disk3 999 1 ${options.diskKb ?? String(400 * 1048576)}`);
    return answerTart(args, input);
  }
  function answerTart(args: readonly string[], input?: string | Buffer): Result {
    const [verb, ...rest] = args;
    const name = verb === "exec" ? rest.filter((value) => !value.startsWith("-"))[0]! : rest.at(-1)!;
    if (verb === "list") return ok(JSON.stringify(options.list ?? [...guests].map(([Name, guest]) => ({ Name, Running: guest.running }))));
    if (verb === "stop") { if (!options.stopFails) guests.get(name)!.running = false; return ok(); }
    if (verb === "delete") { deleted.push(name); guests.delete(name); return ok(); }
    if (verb === "clone") { guests.set(name, { running: false, files: new Set() }); return ok(); }
    if (verb === "ip") return ok(options.noIp ? "" : "192.168.64.9");
    const script = rest.at(-1)!;
    if (script.includes("cat >")) return ok(`${createHash("sha256").update(input ?? "").digest("hex")}  task`);
    if (script === "/usr/bin/true") return ok();
    if (rest.at(-2) === "/bin/cat") return ok(options.report ?? "report body");
    if (script.startsWith("echo marker")) { if (options.writeFails) return { code: 1, stdout: "", stderr: "" }; guests.get(name)!.files.add("marker"); return ok("WRITTEN"); }
    if (options.checkExit !== undefined) return { code: options.checkExit, stdout: "", stderr: "agent unreachable" };
    return ok(guests.get(name)!.files.has("marker") || options.markerSticks ? "PRESENT" : "GONE");
  }
  return { host, lines, guests, deleted, killed };
}

void test("Mac base hashes cover both files and detect single-byte changes", async (context) => {
  const { host } = macHost();
  host.root = mkdtempSync(join(tmpdir(), "mac-base-"));
  context.after(() => rmSync(host.root, { recursive: true, force: true }));
  delete host.hashFiles;
  host.run = () => assert.fail("base hashing must not run host commands");
  const directory = join(host.root, "tart-home", "vms", "mac-base");
  mkdirSync(directory, { recursive: true });
  const disk = Buffer.alloc(4 * 1024 * 1024 + 1, 0xa5);
  const diskPath = join(directory, "disk.img");
  const nvramPath = join(directory, "nvram.bin");
  const emptyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const changedDiskHash = "5529bda0c2c30f3e6bc202829d21236861e9ab93ea16891c51f555b4645b6609";
  writeFileSync(diskPath, disk);
  writeFileSync(nvramPath, Buffer.alloc(0));
  assert.equal(await macBaseHashes(host, "mac-base"), `bc4b7ff66747372e6461b257591b61b2bfa17ad08d80588a0d4f1e04e92cdef3\n${emptyHash}`);
  disk[disk.length - 1] = 0;
  writeFileSync(diskPath, disk);
  assert.equal(await macBaseHashes(host, "mac-base"), `${changedDiskHash}\n${emptyHash}`);
  writeFileSync(nvramPath, Buffer.from([0xff]));
  assert.equal(await macBaseHashes(host, "mac-base"), `${changedDiskHash}\na8100ae6aa1940d0b663bb31cd466142ebbdbd5187131b92d93818987832eb89`);
});

void test("Mac reset refuses missing or non-file base inputs before cloning", async (context) => {
  const { host, guests } = macHost();
  host.root = mkdtempSync(join(tmpdir(), "mac-base-"));
  context.after(() => rmSync(host.root, { recursive: true, force: true }));
  delete host.hashFiles;
  const directory = join(host.root, "tart-home", "vms", "mac-base");
  mkdirSync(directory, { recursive: true });
  const diskPath = join(directory, "disk.img");
  const nvramPath = join(directory, "nvram.bin");
  const reset = () => macReset(host, "mac-base", "mac-run");
  await assert.rejects(reset, { constructor: GuestError, message: /base hashes unreadable for mac-base:.*disk\.img/u });
  writeFileSync(diskPath, "disk");
  await assert.rejects(reset, { constructor: GuestError, message: /base hashes unreadable for mac-base:.*nvram\.bin/u });
  mkdirSync(nvramPath);
  await assert.rejects(reset, { constructor: GuestError, message: /base hashes unreadable for mac-base:.*nvram\.bin/u });
  if (process.platform !== "win32") {
    rmSync(nvramPath, { recursive: true });
    symlinkSync(diskPath, nvramPath);
    await assert.rejects(reset, { constructor: GuestError, message: /base hashes unreadable for mac-base:.*nvram\.bin/u });
  }
  assert.equal(guests.has("mac-run"), false);
});

void test("the Mac gate allows a second guest, refuses a third or low resources, and errors on an unreadable count", async () => {
  const cases: [Options, string | undefined][] = [
    [{}, undefined], [{ running: 1 }, undefined], [{ running: 2 }, "STOP: two guests are already running"], [{ otherTart: true }, "STOP: another account runs tart"],
    [{ freePercent: "30" }, "STOP: free memory under 10 GiB"], [{ diskKb: String(10 * 1048576) }, "STOP: guest storage under 40 GiB free"],
  ];
  for (const [options, stop] of cases) {
    const { host, lines } = macHost(options);
    assert.equal(await macGate(host, true), stop === undefined, stop);
    if (stop) assert.equal(lines.at(-1), stop);
  }
  await assert.rejects(macGate(macHost({ freePercent: "n/a" }).host, true), GuestError);
  for (const list of [{}, [{ Name: "busy" }], [{ Name: "busy", Running: "false" }], [{ Name: "busy", Running: false }, { Name: "busy", Running: false }]]) await assert.rejects(macGate(macHost({ list }).host, true), /guest count unreadable/u);
});

void test("a Mac reset deletes only the base's own run clone, after it stopped, and refuses or errors otherwise", async () => {
  const fresh = macHost();
  assert.equal(await macReset(fresh.host, "mac-base", "mac-run"), true);
  assert.equal(await macReset(fresh.host, "mac-base", "mac-run"), true);
  assert.deepEqual(fresh.deleted, ["mac-run"]);
  fresh.guests.get("mac-run")!.running = true;
  assert.equal(await macReset(fresh.host, "mac-base", "mac-run"), true, "a running run clone is stopped, then reset");
  assert.equal(await macReset(macHost({ running: 1, extraBundle: "other-base" }).host, "mac-base", "mac-run"), true, "two bases and two guests fit on disk");
  const refusals: [Options, string, string, RegExp][] = [
    [{ extraBundle: "personal-dev" }, "mac-base", "personal-dev", /is not the run clone of mac-base/u],
    [{}, "other-base", "other-run", /base other-base not found/u],
    [{ extraBundles: ["other-base", "other-run", "third-base"] }, "mac-base", "mac-run", /bundle limit 4/u],
    [{ baseDrifts: true }, "mac-base", "mac-run", /base files changed/u],
  ];
  for (const [options, base, run, stop] of refusals) {
    const { host, lines, deleted } = macHost(options);
    assert.equal(await macReset(host, base, run), false);
    assert.match(lines.at(-1)!, stop);
    assert.deepEqual(deleted, []);
  }
  const running = macHost({ stopFails: true });
  running.guests.set("mac-run", { running: true, files: new Set() });
  assert.equal(await macReset(running.host, "mac-base", "mac-run"), false);
  assert.deepEqual(running.deleted, []);
  await assert.rejects(macReset(macHost({ extraBundle: "other", badConfig: true }).host, "mac-base", "mac-run"), /unreadable config/u);
});

void test("Mac reset excludes only the configured ready image from the four-bundle limit", async () => {
  const readyImage = "mac-ready";
  const otherGuests = ["member-base", "member-run"];
  for (const [configured, extraBundles, allowed] of [
    [readyImage, [...otherGuests, readyImage], true],
    [undefined, otherGuests, true],
    [undefined, [...otherGuests, readyImage], false],
    [readyImage, [...otherGuests, `${readyImage}-staging`], false],
    [readyImage, [...otherGuests, readyImage, "stray-base"], false],
  ] as const) {
    const { host, guests, lines } = macHost({ extraBundles: [...extraBundles] });
    host.readyImage = configured;
    assert.equal(await macReset(host, "mac-base", "mac-run"), allowed, extraBundles.join(", "));
    assert.equal(guests.has("mac-run"), allowed);
    if (!allowed) assert.equal(lines.at(-1), "STOP: macOS bundle limit 4 reached");
  }
});

void test("Mac reset rejects a reserved ready image name before running host commands", async () => {
  for (const readyImage of ["member-base", "member-run"]) {
    const { host } = macHost({ running: 1, extraBundles: ["mac-run", readyImage] });
    host.readyImage = readyImage;
    host.run = () => assert.fail("invalid ready image reached a host command");
    await assert.rejects(macReset(host, "mac-base", "mac-run"), /CAIRN_TART_READY_IMAGE.*reserved/u);
  }
});

void test("Mac proof rejects invalid ready image names before commands or cleanup", async () => {
  for (const readyImage of ["member-run", "mac-ready/*"]) {
    const { host, guests } = macHost({ extraBundle: "mac-run" });
    host.readyImage = readyImage;
    guests.get("mac-run")!.running = true;
    const commands: string[] = [];
    const run = host.run;
    host.run = (program, args, input) => { commands.push(program); return run(program, args, input); };
    await assert.rejects(macProof(host, "mac-base", "mac-run"), /CAIRN_TART_READY_IMAGE/u);
    assert.deepEqual(commands, []);
    assert.equal(guests.get("mac-run")!.running, true);
  }
});

void test("Mac reset replaces the old clone at the peak and preserves it when over the limit", async () => {
  const { host, guests, lines, deleted } = macHost({ extraBundles: ["member-base", "member-run", "mac-ready"] });
  host.readyImage = "mac-ready";
  for (let reset = 0; reset < 2; reset++) assert.equal(await macReset(host, "mac-base", "mac-run"), true);
  const existing = guests.get("mac-run");
  assert.ok(existing);
  guests.set("stray-base", { running: false, files: new Set() });
  assert.equal(await macReset(host, "mac-base", "mac-run"), false);
  assert.equal(lines.at(-1), "STOP: macOS bundle limit 4 reached");
  assert.equal(guests.get("mac-run"), existing);
  assert.deepEqual(deleted, ["mac-run"]);
});

void test("Mac boot, task and report refuse a base, kill a guest with no IP, and fail an empty report", async () => {
  const { host, lines, killed } = macHost({ noIp: true, extraBundle: "mac-run" });
  assert.equal(await macBoot(host, "mac-base"), false);
  assert.match(lines.at(-1)!, /not a run clone/u);
  assert.equal(await macTaskIn(host, "mac-base", "task.md", Buffer.from("x")), false);
  assert.equal(await macReportOut(macHost({ report: "done" }).host, "mac-base", "/r.md"), undefined);
  assert.equal(await macBoot(host, "mac-run"), false);
  assert.deepEqual(killed, [7]);
  assert.equal(lines.at(-1), "STOP: guest has no IP");
  assert.equal(await macReportOut(macHost({ report: "  \n" }).host, "mac-run", "/r.md"), undefined);
  assert.equal(await macTaskIn(macHost().host, "mac-run", "task.bin", Buffer.from([0xff, 0x00, 0xfe])), true);
});

void test("Mac carry takes the Codex save alone, refuses a missing or empty one, and keeps the previous save when the guest file is missing or empty", async () => {
  const config = { guest: "mac-run", home: "/Users/guest", node: "/usr/local/bin/node", store: "/private/carry" };
  const files = new Map<string, Buffer>([["gh-hosts.yml", Buffer.from("saved-gh")], ["codex-auth.json", Buffer.from("saved-codex")]]);
  const { host, guests } = macHost();
  guests.set(config.guest, { running: true, files: new Set() });
  const store = { read: (name: string) => files.get(name), replace: (name: string, content: Buffer) => { files.set(name, content); } };
  const calls: string[] = [];
  host.run = (_program, args, input) => {
    if (args[0] === "list") return Promise.resolve({ code: 0, stdout: '[{"Name":"mac-run","Running":true}]', stderr: "" });
    const request = JSON.parse(String(input)) as { path: string; data: string };
    calls.push(String(input));
    assert.ok(!args.some(value => value.includes("saved-gh") || value.includes("saved-codex")));
    for (const saved of files.values()) assert.ok(!args.join(" ").includes(saved.toString("base64")));
    return Promise.resolve({ code: 0, stdout: createHash("sha256").update(Buffer.from(request.data, "base64")).digest("hex"), stderr: "" });
  };
  assert.equal(await macCarry(host, config, store, "in"), true);
  assert.deepEqual(calls.map(call => { const request = JSON.parse(call) as { path: string; data: string }; return [request.path, Buffer.from(request.data, "base64").toString()]; }), [["/Users/guest/.codex/auth.json", "saved-codex"]]);
  for (const absent of [undefined, Buffer.alloc(0)]) {
    const missing = { ...store, read: () => absent };
    await assert.rejects(macCarry(host, config, missing, "in"), /save missing, empty or too large/u);
  }
  for (const response of [{ code: 1, stdout: "", stderr: "missing" }, { code: 0, stdout: "", stderr: "" }]) {
    const reading: MacHost = { ...host, run: (program, args, input) => args[0] === "list" ? host.run(program, args, input) : Promise.resolve(response) };
    await assert.rejects(macCarry(reading, config, store, "out"), /stored copy kept/u);
    assert.equal(files.get("codex-auth.json")!.toString(), "saved-codex");
  }
});

void test("the Mac reset proof passes only on an explicit GONE with the base unchanged across the whole proof", async () => {
  const pass = macHost();
  assert.equal(await macProof(pass.host, "mac-base", "mac-run"), true);
  assert.match(pass.lines.at(-1)!, /^RESET_PROOF_PASS/u);
  const failures: [Options, RegExp][] = [[{ markerSticks: true }, /survived the reset/u], [{ writeFails: true }, /marker not written/u],
    [{ baseDrifts: true }, /base files changed during the clone/u], [{ driftFrom: 4 }, /changed during the proof/u], [{ stopFails: true }, /still running/u]];
  for (const [options, expected] of failures) {
    const { host, lines } = macHost(options);
    assert.equal(await macProof(host, "mac-base", "mac-run"), false);
    assert.ok(lines.some((line) => expected.test(line)), String(expected));
  }
  await assert.rejects(macProof(macHost({ checkExit: 255 }).host, "mac-base", "mac-run"), /post-reset check did not run/u);
});

const facts: WindowsFacts = { exists: true, state: "Off", checkpoints: ["base"], memoryGib: 4, freeGib: 16, diskFreeGib: 700, runnerJobs: 0,
  disk: "C:\\vm\\base_1.avhdx", baseDisk: "C:\\vm\\base.vhdx" };

void test("the Windows gate names every reason a guest must not start, and malformed facts are an error", () => {
  assert.deepEqual(windowsGate(facts, true), []);
  assert.deepEqual(windowsGate({ ...facts, exists: false }, true), ["STOP: VM not found"]);
  assert.deepEqual(windowsGate({ ...facts, disk: "c:\\vm\\BASE.vhdx", checkpoints: [], state: "Running", freeGib: 6.9, runnerJobs: 1, diskFreeGib: 12 }, true), [
    "STOP: VM has no base checkpoint", "STOP: active disk is the base disk", "STOP: guest storage under 40 GiB free",
    "STOP: VM is Running, not Off", "STOP: host memory under 7 GiB free", "STOP: CI runner is busy",
  ]);
  assert.deepEqual(windowsGate({ ...facts, state: "Running", runnerJobs: 1 }, false), []);
  assert.throws(() => checkFacts({ ...facts, memoryGib: null }), GuestError);
  assert.throws(() => checkFacts({ ...facts, baseDisk: "" }), /base checkpoint disk unreadable/u);
  assert.deepEqual(windowsGate(facts, true, "clean-1"), ["STOP: VM has no clean-1 checkpoint"]);
});

void test("PowerShell needs a RESULT line and a zero exit, quotes stay literal, and the secrets file is checked before it is read", async () => {
  assert.deepEqual(parseResult("noise\r\nRESULT {\"state\":\"Off\"}\r\n"), { state: "Off" });
  assert.throws(() => parseResult("Done\n"), /without a RESULT line/u);
  await assert.rejects(powershell(() => Promise.resolve({ code: 1, stdout: "", stderr: "Access denied" }), "x"), /exited 1: Access denied/u);
  await assert.rejects(powershell(() => Promise.resolve({ code: 0, stdout: "RESULT {}", stderr: "" }), "x".repeat(13_000)), /over the 32000 limit/u);
  assert.equal(psQuote("it's \u2019; Remove-Item C:\\"), "'it''s \u2019\u2019; Remove-Item C:\\'");
  for (const name of [".profile", "a b", "x'y", "vm\u2019", ""]) assert.throws(() => taskName(name), GuestError);
  const script = powershellScript("cairn-win-member-base", "Emit 1", "C:\\s\\member.json");
  for (const check of ["Get-Item -LiteralPath $secrets", "ReparsePoint", "Get-Acl -LiteralPath $secrets", "S-1-5-18", "throw 'Secrets file is not valid JSON'", "Remove-Variable secret"]) {
    assert.ok(script.includes(check), check);
  }
  assert.ok(script.indexOf("Get-Acl") < script.indexOf("ReadAllText"));
  assert.equal(errorTail("ok\nfirst\nsecret QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=\n"), "first | secret <redacted>");
  const clixml = '#< CLIXML\n<Objs Version="1.1.0.1"><S S="Error">Secrets file must be owner-only_x000D__x000A_</S><S S="Error">At line:9 char:16_x000D__x000A_</S></Objs>';
  assert.equal(errorTail(clixml), "Secrets file must be owner-only");
  assert.equal(errorTail("cat: /Users/admin/Desktop/cairn-task/absent.md: No such file"), "cat: /Users/admin/Desktop/cairn-task/absent.md: No such file");
});

type FakeOptions = { survives?: boolean; hash?: string; recorded?: string; writes?: boolean; stopState?: string; ready?: boolean; diskFreeGib?: number; activeBase?: boolean; state?: string;
  guestJobs?: string; guestDown?: boolean };
function windowsFake(options: FakeOptions = {}) {
  const state = { marker: false, restores: 0, stops: 0, writes: 0, recorded: options.recorded ?? "abc", restored: [] as string[] };
  const ops: WindowsOps = {
    facts: (_vm, checkpoint) => Promise.resolve({ ...facts, checkpoints: ["base", "clean-1"], state: options.state ?? "Off", diskFreeGib: options.diskFreeGib ?? 700,
      disk: options.activeBase ? facts.baseDisk : `${checkpoint}_${state.restores}.avhdx` }),
    restore: (_vm, checkpoint) => { state.restores++; state.restored.push(checkpoint); if (!options.survives) state.marker = false; return Promise.resolve({ state: "Off", disk: `base_${state.restores}.avhdx` }); },
    start: () => Promise.resolve({ ready: options.ready ?? true, session: "person@1", seconds: 30 }),
    stop: () => { state.stops++; return Promise.resolve({ state: options.stopState ?? "Off" }); },
    baseHash: () => Promise.resolve({ path: "base.vhdx", hash: options.hash ?? "abc", recorded: state.recorded }),
    recordBase: (_vm, _checkpoint, hash) => { state.recorded = hash; return Promise.resolve({ path: "base.vhdx.sha256" }); },
    guestWithInput: () => Promise.reject(new Error("unused")),
    storeCheck: () => Promise.resolve({ ok: true }),
    wait: () => Promise.resolve(),
    guest: (_vm, _secrets, block) => {
      if (block.includes("Runner.Worker")) return options.guestDown ? Promise.reject(new GuestError("PowerShell exited 1: The virtual machine is not responding")) : Promise.resolve({ value: options.guestJobs ?? "0" });
      if (block.includes("Set-Content")) state.marker = options.writes !== false;
      return Promise.resolve({ value: block.includes("Set-Content") ? String(state.marker).replace(/^./u, (first) => first.toUpperCase()) : state.marker ? "PRESENT" : "GONE" });
    },
  };
  return { ops, state };
}

void test("the Windows reset proof fails on a surviving marker, a changed or unrecorded base, a missing red side or a failed stop", async () => {
  const lines: string[] = [];
  const say = (line: string) => { lines.push(line); };
  assert.equal(await windowsProof(windowsFake().ops, "vm", "base", "s.json", say), true);
  assert.match(lines.at(-1)!, /^RESET_PROOF_PASS/u);
  const failures = [[{ survives: true }, /survived the reset/u], [{ hash: "def" }, /base disk changed/u], [{ recorded: "" }, /no recorded base hash/u],
    [{ writes: false }, /marker not written/u], [{ stopState: "Running" }, /still Running/u]] as const;
  for (const [options, expected] of failures) {
    assert.equal(await windowsProof(windowsFake(options).ops, "vm", "base", "s.json", say), false);
    assert.ok(lines.some((line) => expected.test(line)), String(expected));
  }
  for (const refused of [{ diskFreeGib: 12 }, { activeBase: true }]) {
    const fake = windowsFake(refused);
    assert.equal(await windowsProof(fake.ops, "vm", "base", "s.json", say), false);
    assert.deepEqual([fake.state.stops, fake.state.restores], [0, 0], "a refused gate leaves the VM as it was");
  }
  const stopped = windowsFake({ ready: false, stopState: "Running" });
  assert.equal(await windowsStart(stopped.ops, "vm", "base", "s.json", say), false);
  assert.equal(lines.at(-1), "STOP: vm still Running");
});

void test("record-base writes the hash once and never overwrites a different one; task files are bytes with a size limit", async () => {
  const lines: string[] = [];
  const say = (line: string) => { lines.push(line); };
  const fresh = windowsFake({ recorded: "" });
  assert.equal(await windowsRecordBase(fresh.ops, "vm", "base", say), true);
  assert.equal(fresh.state.recorded, "abc");
  assert.equal(await windowsRecordBase(windowsFake({ recorded: "zzz" }).ops, "vm", "base", say), false);
  assert.equal(lines.at(-1), "STOP: a different base hash is already recorded");
  const bytes = Buffer.from([0x00, 0xff, 0x10]);
  const writes: string[] = [];
  const echoing = (options: { state?: string; activeBase?: boolean }): WindowsOps => ({ ...windowsFake(options).ops,
    guest: (vm) => { writes.push(vm); return Promise.resolve({ value: createHash("sha256").update(bytes).digest("hex") }); } });
  const echo = echoing({ state: "Running" });
  for (const unsafe of [{ state: "Off" }, { state: "Running", activeBase: true }]) assert.equal(await windowsTaskIn(echoing(unsafe), "vm", "s.json", "task.bin", bytes, say), false);
  assert.deepEqual(writes, [], "nothing is written into a stopped guest or one running on its base disk");
  assert.equal(await windowsTaskIn(echo, "vm", "s.json", "task.bin", bytes, say), true);
  assert.equal(await windowsTaskIn(echo, "vm", "s.json", "task.bin", Buffer.from("other"), say), false);
  assert.equal(await windowsTaskIn(echo, "vm", "s.json", "big.md", Buffer.alloc(6145), say), false);
  assert.equal(lines.at(-1), "STOP: task file over 6144 bytes");
});

void test("a reset restores the named checkpoint and refuses a guest whose runner has a job or cannot say", async () => {
  const lines: string[] = [];
  const say = (line: string) => { lines.push(line); };
  const named = windowsFake({ state: "Running" });
  assert.equal(await windowsReset(named.ops, "vm", "clean-1", "s.json", say), true);
  assert.deepEqual(named.state.restored, ["clean-1"]);
  const busy = windowsFake({ state: "Running", guestJobs: "1" });
  assert.equal(await windowsReset(busy.ops, "vm", "clean-1", "s.json", say), false);
  assert.equal(lines.at(-1), "STOP: the guest's runner is busy (1 job)");
  assert.equal(busy.state.restores, 0);
  const down = windowsFake({ state: "Running", guestDown: true });
  await assert.rejects(windowsReset(down.ops, "vm", "clean-1", "s.json", say), /could not ask the guest.*nothing reset/u);
  assert.equal(down.state.restores, 0);
  await assert.rejects(windowsReset(windowsFake({ state: "Running", guestJobs: "" }).ops, "vm", "clean-1", "s.json", say), /job count unreadable/u);
});

const sddl = "O:S-1-5-21-1-2-3-1000G:S-1-5-21-1-2-3-513D:PAI(A;;FA;;;S-1-5-21-1-2-3-1000)";
const entries: CarryEntry[] = [
  { name: "claude.json", guest: "C:\\Users\\person\\.claude\\.credentials.json", sddl, writeBack: true },
  { name: "windows.json", guest: "C:\\Users\\person\\.config\\cairn-replica-access\\windows.json", sddl, writeBack: false },
];
const config = { vm: "vm", secrets: "C:\\s\\host.json", store: "C:\\carry", runnerDir: "C:\\Users\\person\\actions-runner" };
function memoryStore(held: Record<string, string>) {
  const files = new Map<string, Buffer>(Object.entries(held).map(([name, text]) => [name, Buffer.from(text)]));
  const replaced: string[] = [];
  const store: CarryStore = { list: () => entries, read: (name) => files.get(name), replace: (name, content) => { replaced.push(name); files.set(name, content); } };
  return { store, files, replaced };
}
function carryOps(guestFiles: Record<string, string>, replies: Record<string, string> = {}, state = "Running") {
  const inputs: { input: string; values: string[] }[] = [];
  const ops: WindowsOps = { ...windowsFake({ state }).ops,
    guestWithInput: (_vm, _secrets, _block, input, ...values) => {
      inputs.push({ input, values });
      return Promise.resolve({ value: replies[values[0]!] ?? createHash("sha256").update(Buffer.from(input, "base64")).digest("hex") });
    },
    guest: (_vm, _secrets, _block, path) => Promise.resolve({ value: path !== undefined && path in guestFiles ? `DATA:${Buffer.from(guestFiles[path]!).toString("base64")}` : "MISSING" }),
  };
  return { ops, inputs };
}

void test("carry-in sends file contents on stdin only, and fails on a missing stored copy, a missing guest folder or a changed file", async () => {
  const lines: string[] = [];
  const say = (line: string) => { lines.push(line); };
  const { ops, inputs } = carryOps({});
  assert.equal(await windowsCarryIn(ops, config, memoryStore({ "claude.json": "{\"a\":1}", "windows.json": "{}" }).store, say), true);
  assert.equal(inputs.length, 2);
  for (const { input, values } of inputs) assert.ok(!values.some((value) => value.includes(input)), "contents never travel as a block argument");
  assert.equal(await windowsCarryIn(ops, config, memoryStore({ "claude.json": "{}" }).store, say), false);
  assert.equal(lines.at(-1), "STOP: carry store has no windows.json");
  const refusing = carryOps({}, { [entries[0]!.guest]: "NOPARENT", [entries[1]!.guest]: "0000" });
  assert.equal(await windowsCarryIn(refusing.ops, config, memoryStore({ "claude.json": "{}", "windows.json": "{}" }).store, say), false);
  assert.deepEqual(lines.slice(-2), ["STOP: claude.json not carried in: its folder is missing in the guest", "STOP: windows.json not carried in: it did not arrive intact"]);
  const stopped = carryOps({}, {}, "Off"), full = memoryStore({ "claude.json": "{}", "windows.json": "{}" }).store;
  assert.equal(await windowsCarryIn(stopped.ops, config, full, say), false);
  assert.equal(stopped.inputs.length, 0, "a stopped guest gets nothing");
  assert.equal(await windowsCarryIn(ops, config, memoryStore({}).store, say, "clean-9"), false);
  assert.equal(lines.at(-1), "STOP: VM has no clean-9 checkpoint");
  assert.ok(!lines.join("\n").includes("{\"a\":1}"), "no contents reach the output");
});

void test("carry-out writes back only changed rotating files, keeps the stored copy when the guest's is missing or invalid, and captures a first copy", async () => {
  const lines: string[] = [];
  const say = (line: string) => { lines.push(line); };
  const claude = entries[0]!.guest;
  const windows = entries[1]!.guest;
  const unchanged = memoryStore({ "claude.json": "{\"t\":1}", "windows.json": "{}" });
  assert.equal(await windowsCarryOut(carryOps({ [claude]: "{\"t\":1}", [windows]: "{\"other\":1}" }).ops, config, unchanged.store, say), true);
  assert.deepEqual(unchanged.replaced, [], "a held file that does not rotate is never overwritten");
  const rotated = memoryStore({ "claude.json": "{\"t\":1}", "windows.json": "{}" });
  assert.equal(await windowsCarryOut(carryOps({ [claude]: "{\"t\":2}" }).ops, config, rotated.store, say), true);
  assert.deepEqual([rotated.replaced, rotated.files.get("claude.json")!.toString()], [["claude.json"], "{\"t\":2}"]);
  for (const guestFiles of [{}, { [claude]: "not json" }]) {
    const kept = memoryStore({ "claude.json": "{\"t\":1}", "windows.json": "{}" });
    assert.equal(await windowsCarryOut(carryOps(guestFiles).ops, config, kept.store, say), false, "a rotating file the run lost fails the write-back");
    assert.deepEqual(kept.replaced, []);
  }
  assert.match(lines.at(-1)!, /not valid JSON; stored copy kept/u);
  const first = memoryStore({ "claude.json": "{\"t\":1}" });
  assert.equal(await windowsCarryOut(carryOps({ [claude]: "{\"t\":1}", [windows]: "{\"w\":1}" }).ops, config, first.store, say), true);
  assert.deepEqual(first.replaced, ["windows.json"]);
});

void test("a store that still lists a GitHub login never gets it into a guest or back out, and needs no file for it", async () => {
  const login: CarryEntry = { name: "gh-hosts.yml", guest: "C:\\Users\\person\\AppData\\Roaming\\GitHub CLI\\hosts.yml", sddl, writeBack: true }, claude = entries[0]!.guest;
  const renamed = { ...login, name: "github.yml" }, moved = { ...renamed, guest: "C:\\Users\\person\\.config\\gh\\hosts.yml" }, named = { ...login, guest: "C:\\Users\\person\\elsewhere.yml" };
  assert.equal(isGitHubLogin({ name: "claude.json", guest: "C:\\Users\\person\\gh\\.claude.json" }), false);
  for (const [listedLogin, held] of [[login, {}], [login, { "gh-hosts.yml": "saved login" }], [renamed, {}], [moved, {}], [named, {}]] as const) {
    const lines: string[] = [], { store, replaced } = memoryStore({ "claude.json": "{}", "windows.json": "{}", ...held });
    const listed: CarryStore = { ...store, list: () => [listedLogin, ...entries] };
    const { ops, inputs } = carryOps({ [claude]: "{\"t\":2}", [listedLogin.guest]: "login made in the guest" });
    assert.equal(await windowsCarryIn(ops, config, listed, line => { lines.push(line); }), true);
    assert.deepEqual(inputs.map(({ values }) => values[0]), entries.map(entry => entry.guest));
    assert.equal(await windowsCarryOut(ops, config, listed, line => { lines.push(line); }), true);
    assert.deepEqual(replaced, ["claude.json"]);
    assert.equal(lines.filter(line => line === `CARRY_SKIP ${listedLogin.name}: no guest gets a GitHub login`).length, 2);
  }
});

void test("runner-ready needs a listener and a 'Listening for Jobs' log from this boot, waits otherwise, and errors on unreadable state", async () => {
  const lines: string[] = [];
  const say = (line: string) => { lines.push(line); };
  const states = ["0 True", "1 False", "1 True"];
  const ready: WindowsOps = { ...windowsFake({ state: "Running" }).ops, guest: () => Promise.resolve({ value: states.shift() ?? "1 True" }) };
  assert.equal(await windowsRunnerReady(ready, config, say), true);
  assert.equal(lines.at(-1), "RUNNER_READY vm after 20s");
  let polls = 0;
  const never: WindowsOps = { ...ready, guest: () => { polls++; return Promise.resolve({ value: "1 False" }); } };
  assert.equal(await windowsRunnerReady(never, config, say), false);
  assert.equal(polls, RUNNER_READY_ATTEMPTS);
  await assert.rejects(windowsRunnerReady({ ...ready, guest: () => Promise.resolve({ value: "Access denied" }) }, config, say), /runner state unreadable/u);
});

void test("carry manifests, guest configs and --checkpoint refuse unsafe shapes", async () => {
  assert.equal(parseManifest(entries).length, 2);
  const bad: [Partial<CarryEntry>[], RegExp][] = [
    [[{ ...entries[0], guest: "C:\\Windows\\system.ini" }], /under C:\\Users/u], [[{ ...entries[0], guest: "C:\\Users\\person\\..\\x" }], /under C:\\Users/u],
    [[{ ...entries[0], sddl: "D:(A;;FA;;;WD)" }], /owner SID, a group and a protected DACL/u],
    [[{ ...entries[0], sddl: "O:S-1-5-21-1-2-3-1000G:S-1-5-21-1-2-3-513D:AI(A;;FA;;;S-1-5-21-1-2-3-1000)" }], /protected DACL/u], [[entries[0]!, { ...entries[1], name: "claude.json" }], /repeated/u],
    [[{ ...entries[0], name: "x.previous" }], /reserved/u], [[], /1 to 32 entries/u],
    [[{ ...entries[0], sddl: "O:S-1-5-21-1-2-3-1000G:S-1-5-21-1-2-3-513D:PAI(A;ID;FA;;;SY)" }], /inherited ACEs/u],
  ];
  for (const [manifest, expected] of bad) assert.throws(() => parseManifest(manifest), expected);
  assert.equal(parseManifest([{ ...entries[0], sddl: "O:S-1-5-21-1-2-3-1000G:DUD:P(A;;FA;;;S-1-5-21-1-2-3-1000)" }]).length, 1, "a group alias is accepted");
  assert.throws(() => parseGuestConfig({ ...config, store: "carry" }), /store must be an absolute/u);
  assert.throws(() => parseGuestConfig({ ...config, vm: undefined }), /vm must be a VM name/u);
  assert.throws(() => parseManifest([{ ...entries[0], guest: "C:\\Users\\person\\x.json:stream" }]), /under C:\\Users/u);
  assert.deepEqual(checkpointOption(["vm", "--checkpoint", "clean-1"]), { checkpoint: "clean-1", rest: ["vm"] });
  assert.equal(checkpointOption(["vm", "--checkpoint"]), undefined);
  assert.equal(await main(["windows", "gate", "vm", "--checkpoint", "bad name"], () => {}, () => windowsFake().ops), 3);
  assert.equal(await main(["windows", "gate", "vm", "--checkpoint", "clean-1"], () => {}, () => windowsFake().ops), 0);
});

void test("the real carry write sends file contents on stdin, never in the PowerShell command line", async () => {
  const calls: { args: readonly string[]; input?: string | Buffer | undefined }[] = [];
  const run = (_program: string, args: readonly string[], input?: string | Buffer): Promise<Result> => {
    calls.push({ args, input });
    return Promise.resolve({ code: 0, stdout: 'RESULT {"value":"ok"}', stderr: "" });
  };
  const content = Buffer.from('{"refreshToken":"carry-secret-sentinel"}').toString("base64");
  await windowsOps(run).guestWithInput("vm", "C:\\s\\host.json", "param($data,$path) $path", content, "C:\\Users\\person\\x.json");
  const script = Buffer.from(calls[0]!.args.at(-1)!, "base64").toString("utf16le");
  assert.equal(calls[0]!.input, content);
  assert.ok(!calls[0]!.args.join(" ").includes(content) && !script.includes(content), "the contents never reach the command line");
  assert.match(script, /\[Console\]::In\.ReadToEnd\(\)/u);
});

void test("the file store keeps the replaced copy, reads a missing file as absent, and refuses an unreadable manifest", () => {
  const directory = mkdtempSync(join(tmpdir(), "carry-"));
  try {
    assert.throws(() => fileStore(directory).list(), /manifest unreadable/u);
    writeFileSync(join(directory, "manifest.json"), JSON.stringify(entries));
    const store = fileStore(directory);
    assert.equal(store.list().length, 2);
    assert.equal(store.read("claude.json"), undefined);
    store.replace("claude.json", Buffer.from("first"));
    assert.deepEqual(readdirSync(directory).sort(), ["claude.json", "manifest.json"]);
    store.replace("claude.json", Buffer.from("second"));
    assert.equal(store.read("claude.json")!.toString(), "second");
    assert.equal(readFileSync(join(directory, "claude.json.previous"), "utf8"), "first");
    rmSync(join(directory, "claude.json.previous"));
    mkdirSync(join(directory, "claude.json.previous"));
    assert.throws(() => store.replace("claude.json", Buffer.from("third")));
    assert.deepEqual(readdirSync(directory).filter((name) => name.endsWith(".tmp")), [], "a failed replace leaves no temporary copy");
    assert.equal(store.read("claude.json")!.toString(), "second", "a failed replace keeps the stored copy");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
