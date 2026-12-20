import assert from "node:assert/strict";
import { appendFile, lstat, mkdir, mkdtemp, open, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readRegistrySnapshot } from "@cairn/contract/fleet-revocation";
import type { NativeFileReading } from "@cairn/host-service";
import { currentWindowsScriptSignal } from "@cairn/host-service/windows-powershell";
import { fileSymlinkSkip } from "../../../test-support/symlink.mts";
import { RegistryFollower, type FollowerLogEntry } from "../src/follower.ts";
import { createRegistryRead } from "../src/registry-read.ts";
import { bumpChangeTime, FLEET_NODE, GATEWAY_NODE, HANG_CEILING_MILLISECONDS, snapshotOf, StepClock, secretOf, until } from "./support.mts";

const options = { timeout: HANG_CEILING_MILLISECONDS };
const USER = "HOST\\admin";

type Inspect = (path: string, kind: "file" | "directory") => Promise<NativeFileReading>;

async function honest(path: string): Promise<Extract<NativeFileReading, { kind: "read" }>> {
  const entry = await lstat(path, { bigint: true });
  return {
    kind: "read", owner: USER, user: USER, reparse: false, private: true, realPath: path,
    identity: { volume: entry.dev.toString(16).toUpperCase().padStart(8, "0"), fileId: entry.ino.toString(16).toUpperCase().padStart(16, "0") },
  };
}

const stat = (path: string) => lstat(path, { bigint: true });

function registryFixture(root: string) {
  const statePath = join(root, "state", "fleet-revocation.json");
  const clock = new StepClock();
  const logs: FollowerLogEntry[] = [];
  const fs = { stat, open };
  let inspect: Inspect = honest;
  let files = 0;
  const read = createRegistryRead({
    platform: "win32", clock, log: entry => logs.push(entry),
    inspect: (path, kind) => { if (kind === "file") files += 1; return inspect(path, kind); },
    stat: path => fs.stat(path), open: (path, flags) => fs.open(path, flags),
  });
  const publish = async (generation: number): Promise<void> => {
    await writeFile(`${statePath}.next`, JSON.stringify({ version: 1, ...snapshotOf(generation, [GATEWAY_NODE, FLEET_NODE]) }), { mode: 0o600 });
    await rename(`${statePath}.next`, statePath);
  };
  const follow = (reader = read) => new RegistryFollower({ statePath, clock, read: reader, log: entry => logs.push(entry) });
  const inspections = () => logs.filter(entry => entry.event === "registry-inspection");
  return { statePath, clock, logs, fs, follow, inspections, fileInspections: () => files, inspectWith: (next: Inspect) => { inspect = next; }, read, publish };
}

type RegistryFixture = ReturnType<typeof registryFixture>;

async function withRegistry(run: (registry: RegistryFixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(await realpath(tmpdir()), "cai2535-relay-"));
  const registry = registryFixture(root);
  try {
    await mkdir(dirname(registry.statePath), { mode: 0o700 });
    await registry.publish(1);
    await run(registry);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

void test("the relay reads v1 and strict role-bearing v2 registry documents", options, () => withRegistry(async (registry) => {
  const { statePath, read } = registry;
  const snapshot = snapshotOf(2, [FLEET_NODE]);
  for (const version of [1, 2]) {
    const admitted = version === 1 ? snapshot.admitted : snapshot.admitted.map(row => ({ ...row, role: "director", crew: "ops" }));
    const document = { version, ...snapshot, admitted };
    await writeFile(statePath, JSON.stringify(document), { mode: 0o600 });
    assert.deepEqual(await read(statePath), { kind: "present", snapshot: { ...snapshot, admitted } });
    if (version === 2) {
      for (const row of [{ ...admitted[0], extra: true }, { ...admitted[0], role: "host" }, { ...admitted[0], crew: undefined }]) {
        await writeFile(statePath, JSON.stringify({ ...document, admitted: [row] }));
        assert.equal((await read(statePath)).kind, "malformed");
      }
    }
  }
}));

void test("on Windows an unchanged registry is inspected once, however often it is read", options, (context) => withRegistry(async (registry) => {
  const { clock, logs } = registry;
  registry.inspectWith((path, kind) => { if (kind === "file") clock.advance(750); return honest(path); });
  const follower = registry.follow();
  context.after(() => follower.stop());
  await follower.start();
  clock.advance(1_000 - clock.now());
  await until(() => logs.filter(entry => entry.event === "registry-read").length === 2);
  assert.deepEqual(logs.filter(entry => entry.event === "registry-read").map(({ outcome, durationMs, aclCacheMiss }) => [outcome, durationMs, aclCacheMiss]),
    [["ok", 750, true], ["ok", 0, false]]);
}));

void test("on Windows registry key changes distinguish publishes from sibling churn", options, () => withRegistry(async registry => {
  const { statePath, read } = registry;
  const directory = dirname(statePath);
  const sibling = join(directory, "sibling");
  const bumpDirectoryChangeTime = () => {
    registry.fs.stat = async path => {
      const entry = await stat(path);
      if (path === directory) entry.ctimeNs += 1n;
      return entry;
    };
  };
  const replaceDirectory = async () => {
    const replacement = directory + ".replacement";
    await mkdir(replacement);
    registry.fs.stat = path => stat(path === directory ? replacement : path);
    registry.inspectWith(async (path, kind) => ({ ...await honest(kind === "directory" ? replacement : path), realPath: path }));
  };
  for (const [step, change, expectedInspections, generation] of [
    ["initial read", () => Promise.resolve(), 1, 1],
    ["create sibling", () => writeFile(sibling, "new"), 1, 1],
    ["rename sibling", () => rename(sibling, sibling + ".renamed"), 1, 1],
    ["delete sibling", () => rm(sibling + ".renamed"), 1, 1],
    ["bump directory ctime", bumpDirectoryChangeTime, 1, 1],
    ["replace directory", replaceDirectory, 2, 1],
    ["publish", () => registry.publish(2), 3, 2],
    ["bump file ctime", () => bumpChangeTime(statePath), 4, 2],
    ["append to file", () => appendFile(statePath, "\n"), 5, 2],
  ] as const) {
    await change();
    const result = await read(statePath);
    assert.deepEqual([result.kind === "present" && result.snapshot.generation, registry.fileInspections()], [generation, expectedInspections],
      `${step}: ${JSON.stringify(registry.inspections().map(({ outcome, moved }) => ({ outcome, moved })))}`);
  }
}));

void test("on Windows a failed or thrown inspection reads as unreadable and is never cached as a pass", options, () => withRegistry(async (registry) => {
  registry.inspectWith(() => Promise.resolve({ kind: "unreadable", reason: "powershell timed out" }));
  assert.deepEqual(await registry.read(registry.statePath), { kind: "unreadable" });
  const { logs } = registry;
  const follower = registry.follow();
  for (const code of ["EACCES", registry.statePath]) {
    registry.inspectWith(() => Promise.reject(Object.assign(new Error(registry.statePath), { code })));
    await follower.start();
    follower.stop();
  }
  const unreadable = { event: "registry-read", registry: "fleet-revocation.json", outcome: "unreadable", durationMs: 0, aclCacheMiss: true };
  assert.deepEqual(logs.filter(entry => entry.event === "registry-read"), [{ ...unreadable, errorCode: "EACCES" }, unreadable]);
  registry.inspectWith(honest);
  assert.equal((await registry.read(registry.statePath)).kind, "present");
  assert.equal(registry.fileInspections(), 4);
}));

void test("on Windows an Administrators-owned or Everyone-writable registry is unreadable while the contract reader calls it present", options, () => withRegistry(async (registry) => {
  assert.equal((await readRegistrySnapshot(registry.statePath, "win32")).kind, "present");
  const { identity } = await honest(registry.statePath);
  const unsafe: ReadonlyArray<readonly ["file" | "directory", Partial<Awaited<ReturnType<typeof honest>>>, string]> = [
    ["file", { owner: "BUILTIN\\Administrators" }, "rejected"],
    ["file", { private: false }, "rejected"],
    ["directory", { private: false }, "rejected"],
    ["file", { identity: { volume: "00000000", fileId: "0000000000000001" } }, "identity-mismatch"],
    ["directory", { identity: { volume: "00000000", fileId: "0000000000000001" } }, "identity-mismatch"],
    ["file", { identity: { ...identity, fileId: "1" + identity.fileId } }, "identity-mismatch"],
    ["file", { identity: { ...identity, volume: "invalid" } }, "identity-mismatch"],
    ["file", { reparse: true }, "rejected"],
  ];
  for (const [target, patch, outcome] of unsafe) {
    registry.inspectWith(async (path, kind) => ({ ...await honest(path), ...(kind === target ? patch : {}) }));
    assert.deepEqual(await registry.read(registry.statePath), { kind: "unreadable" });
    assert.equal(registry.inspections().at(-1)?.outcome, outcome);
  }
}));

function holdFiles(registry: RegistryFixture, readDirectory: Inspect = honest) {
  const held: { signal: AbortSignal; release: (pass?: boolean) => void }[] = [];
  registry.inspectWith(async (path, kind) => {
    if (kind === "directory") return readDirectory(path, kind);
    const reading = await honest(path);
    const result = Promise.withResolvers<NativeFileReading>();
    held.push({ signal: currentWindowsScriptSignal()!, release: (pass = true) =>
      result.resolve(pass ? reading : { kind: "unreadable", reason: "fixture failure" }) });
    return result.promise;
  });
  return held;
}

void test("Windows identities compare as unsigned integers without rounding and reject index zero", options, async () => {
  for (const [target, ino, fileId, outcome, calls] of [
    ["file", 9_007_199_254_740_993n, "0020000000000001", "present", 1],
    ["file", -9_223_372_036_854_775_807n, "8000000000000001", "present", 1],
    ["file", 0n, "0000000000000000", "unreadable", 0],
    ["directory", 0n, "0000000000000000", "unreadable", 0],
  ] as const) await withRegistry(async registry => {
    const changed = target === "file" ? registry.statePath : dirname(registry.statePath);
    const identity = { dev: -2_147_483_647n, ino };
    registry.fs.stat = async path => Object.assign(await stat(path), path === changed ? identity : {});
    registry.fs.open = async (path, flags) => {
      const handle = await open(path, flags);
      const realStat = handle.stat.bind(handle);
      handle.stat = (async (options: Parameters<typeof realStat>[0]) => Object.assign(await realStat(options), identity)) as typeof handle.stat;
      return handle;
    };
    registry.inspectWith(async (path, kind) => ({ ...await honest(path), ...(kind === target ? { identity: { volume: "80000001", fileId } } : {}) }));
    assert.deepEqual([(await registry.read(registry.statePath)).kind, registry.fileInspections()], [outcome, calls]);
  });
});

void test("slow same-key polls share an inspection through sibling churn and retry only after failure", options, async () => {
  for (const [elapsed, pass, joinedOutcome, terminal] of [
    [12_000, true, "unreadable", ["slow", "passed"]],
    [10_000, true, "present", ["slow", "passed"]],
    [10_000, false, "unreadable", ["slow", "unavailable", "passed"]],
  ] as const) await withRegistry(async registry => {
    const { clock, read, statePath } = registry;
    const held = holdFiles(registry);
    const polls = [read(statePath, undefined, undefined, undefined, 2_000)];
    await until(() => held.length === 1);
    clock.advance(10_000);
    await writeFile(join(dirname(statePath), "sibling"), "churn");
    for (let joined = 0; joined < 2; joined += 1) {
      const ready = Promise.withResolvers<void>();
      polls.push(read(statePath, ready.resolve, undefined, undefined, 12_000));
      await ready.promise;
    }
    clock.advance(elapsed - clock.now());
    assert.deepEqual([registry.fileInspections(), registry.inspections()[0]?.durationMs], [1, 10_000]);
    held[0]!.release(pass);
    assert.deepEqual((await Promise.all(polls)).map(result => result.kind), ["unreadable", joinedOutcome, joinedOutcome]);
    registry.inspectWith(honest);
    assert.equal((await read(statePath)).kind, "present");
    assert.deepEqual(registry.inspections().map(entry => entry.outcome), terminal);
    assert.equal(registry.inspections().at(-1)?.ordinal, pass ? 1 : 2);
  });
});

void test("commit and per-poll checks refuse expired, vanished, or replaced registry files", options, async () => {
  for (const [change, atOpen, cached, outcome, mismatch] of [
    ["timeout", 1, false, "unavailable", undefined],
    ["vanished", 1, false, "unavailable", undefined],
    ["publish", 1, false, "identity-mismatch", "joined-read"],
    ["publish", 2, false, "passed", "joined-read"],
    ["publish", 1, true, "passed", "cache-hit"],
    ["expired-swap", 1, true, "passed", undefined],
  ] as const) await withRegistry(async registry => {
    const { read, statePath, clock } = registry;
    if (cached) await read(statePath);
    let opens = 0;
    registry.fs.open = async (path, flags) => {
      if (++opens === atOpen) {
        if (change === "vanished") await rm(path);
        if (change === "publish" || change === "expired-swap") await registry.publish(2);
        if (change === "timeout" || change === "expired-swap") clock.advance(2_000);
      }
      return open(path, flags);
    };
    const observed: string[] = [];
    const poll = await read(statePath, undefined, undefined, undefined, change === "expired-swap" ? 2_000 : Infinity, source => observed.push(source));
    assert.deepEqual([poll.kind, registry.inspections().at(-1)?.outcome, observed[0]], ["unreadable", outcome, mismatch]);
    if (change === "timeout") assert.deepEqual([(await read(statePath)).kind, registry.fileInspections()], ["present", 2]);
  });
});

void test("invalid observations and inspector failure abort a still-pending inspection", options, async () => {
  for (const [cause, result, outcome] of [["missing", "missing", "superseded"], ["symlink", "unreadable", "superseded"], ["inspector", "unreadable", "unavailable"]] as const) {
    if (cause === "symlink" && fileSymlinkSkip) continue;
    await withRegistry(async registry => {
      const { read, statePath } = registry;
      const reject = Promise.withResolvers<NativeFileReading>();
      const held = holdFiles(registry, cause === "inspector" ? () => reject.promise : honest);
      const pending = read(statePath);
      await until(() => held.length === 1);
      if (cause === "inspector") reject.resolve({ kind: "unreadable", reason: "fixture failure" });
      else await rename(statePath, statePath + ".original");
      if (cause === "symlink") await symlink(statePath + ".original", statePath);
      const observation = await (cause === "inspector" ? pending : read(statePath));
      const aborted = held[0]!.signal.aborted;
      held[0]!.release();
      assert.deepEqual([observation.kind, (await pending).kind, aborted, registry.inspections().map(entry => entry.outcome)],
        [result, "unreadable", true, [outcome]]);
    });
  }
});

void test("cancelled and superseded inspections retain slots while only the latest waiter launches", options, () => withRegistry(async registry => {
  const { read, statePath, publish } = registry;
  const run = new AbortController();
  const held = holdFiles(registry);
  const stopped = read(statePath, undefined, undefined, run.signal);
  try {
    await until(() => held.length === 1);
    run.abort();
    const restarted = read(statePath);
    await until(() => held.length === 2);
    assert.deepEqual(held.map(entry => entry.signal.aborted), [true, false]);
    const sharing = read(statePath, () => held[1]!.release());
    assert.deepEqual([(await restarted).kind, (await sharing).kind], ["present", "present"]);
    await publish(2);
    const superseded = read(statePath);
    await until(() => held.length === 3);
    await publish(3);
    const waiting = read(statePath);
    await superseded;
    await publish(4);
    const latest = read(statePath);
    assert.deepEqual([(await stopped).kind, (await waiting).kind, registry.fileInspections()], ["unreadable", "unreadable", 3]);
    held[0]!.release();
    await until(() => held.length === 4);
    held[3]!.release();
    assert.deepEqual([(await latest).kind, ...registry.inspections().map(({ outcome, phase, inFlight }) => [outcome, phase, inFlight])], [
      "present", ["cancelled", "running", 1], ["passed", "running", 1],
      ["superseded", "running", 2], ["superseded", "queued", 2], ["passed", "running", 1],
    ]);
  } finally { for (const gate of held) gate.release(); }
}));

void test("older ENOENT observations cannot clear a newer pass or cache hit", options, () => withRegistry(async registry => {
  for (const newer of ["pass", "cache hit", "expired", "missing"]) {
    const release = Promise.withResolvers<Awaited<ReturnType<typeof stat>>>();
    registry.fs.stat = () => { registry.fs.stat = stat; return release.promise; };
    const older = registry.read(registry.statePath, undefined, undefined, undefined, registry.clock.now() + 2_000);
    if (newer === "pass" || newer === "cache hit") await registry.read(registry.statePath);
    if (newer === "expired") registry.clock.advance(2_000);
    release.reject(Object.assign(new Error("fixture missing"), { code: "ENOENT" }));
    assert.deepEqual([(await older).kind, (await registry.read(registry.statePath)).kind, registry.fileInspections()],
      [newer === "missing" ? "missing" : "unreadable", "present", newer === "missing" ? 2 : 1], newer);
  }
}));

void test("a restarted follower ignores stopped preparation and joins a poll that it abandoned", options, context => withRegistry(async registry => {
  const initial = await stat(registry.statePath);
  const oldStat = Promise.withResolvers<Awaited<ReturnType<typeof stat>>>();
  registry.fs.stat = () => { registry.fs.stat = stat; return oldStat.promise; };
  let misses = 0;
  const read: typeof registry.read = (path, onMiss, ...args) =>
    registry.read(path, () => { misses += 1; onMiss?.(); }, ...args);
  const follower = registry.follow(read);
  context.after(() => follower.stop());
  const stopped = follower.start();
  follower.stop();
  await stopped;
  const held = holdFiles(registry);
  const restarted = follower.start();
  oldStat.resolve(initial);
  await until(() => held.length === 1);
  registry.clock.advance(2_000);
  await restarted;
  await until(() => misses === 2);
  held[0]!.release();
  await until(() => registry.logs.some(entry => entry.event === "registry-read" && entry.outcome !== "timeout"));
  assert.deepEqual([follower.admit(secretOf(FLEET_NODE)).kind, registry.fileInspections()], ["admitted", 1]);
  assert.deepEqual(registry.logs.filter(entry => entry.event === "registry-read").map(entry => entry.outcome), ["timeout", "ok"]);
}));
