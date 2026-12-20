import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST, resolveConfigFilePath, resolveRegistryReloadPaths } from "@cairn/contract/config";
import { buildInstallConfig } from "@cairn/contract/install-config";
import type { NativeFileReading } from "@cairn/host-service";
import { ExactReloadConfigError, createRequestedReload, readExactReloadConfig } from "../src/connector-uplink/registry-reload-report.ts";
import { startRegistryReloadTrigger } from "../src/connector-uplink/registry-reload-trigger.ts";
import type { FleetReloadOutcome } from "../src/connector-uplink/registry-reload.ts";

const USER = "HOST\\admin";
const applied: FleetReloadOutcome = { kind: "applied", generation: 1, added: [], removed: [], rotated: [] };

type Inspection = Readonly<{ path: string; kind: "file" | "directory" }>;

type World = Awaited<ReturnType<typeof createWorld>>;

async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const created = await createWorld();
  try { await run(created); } finally { await rm(created.root, { recursive: true, force: true }); }
}

async function createWorld() {
  const root = await mkdtemp(join(await realpath(tmpdir()), "cai2535-reload-"));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const attemptId = randomUUID();
  const paths = resolveRegistryReloadPaths(environment, attemptId);
  const configPath = resolveConfigFilePath(environment);
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
  await mkdir(paths.directory, { recursive: true, mode: 0o700 });
  const configText = `${JSON.stringify(buildInstallConfig({ role: "host", nodeId: "host-fixture", browserOrigin: `https://${BACKUP_GITHUB_SSH_HOST}`, tunnelName: "fixture", environment }))}\n`;
  // Group- and world-readable on purpose: on Windows the mode bits say nothing, the access list decides.
  await writeFile(configPath, configText, { mode: 0o644 });
  const configDigest = createHash("sha256").update(configText).digest("hex");
  const releaseDigest = createHash("sha256").update(randomUUID()).digest("hex");
  const inspections: Inspection[] = [];
  let answer = async (path: string, kind: "file" | "directory"): Promise<NativeFileReading> => {
    const entry = await lstat(path, { bigint: true });
    return {
      kind: "read", owner: USER, user: USER, reparse: false, private: true, realPath: path,
      identity: kind === "file" ? { volume: entry.dev.toString(16).toUpperCase().padStart(8, "0"), fileId: entry.ino.toString(16).toUpperCase().padStart(16, "0") } : { volume: "0", fileId: "0" },
    };
  };
  const host = {
    platform: "win32" as const,
    inspect: (path: string, kind: "file" | "directory") => { inspections.push({ path, kind }); return answer(path, kind); },
  };
  return {
    root, environment, attemptId, paths, configPath, configDigest, releaseDigest, host, inspections,
    answerWith(next: (path: string, kind: "file" | "directory", honest: NativeFileReading) => NativeFileReading) {
      const honestAnswer = answer;
      answer = async (path, kind) => next(path, kind, await honestAnswer(path, kind));
    },
    async writeRequest(pid = process.pid) {
      await writeFile(paths.requestPath, JSON.stringify({ version: 1, attemptId, configDigest, pid, releaseDigest }), { mode: 0o644 });
    },
  };
}

void test("on Windows the reload reads the config through the owner and access-list check, not mode bits", () => withWorld(async (world) => {
  const loaded = await readExactReloadConfig(world.environment, () => undefined, world.host);
  assert.equal(loaded.configDigest, world.configDigest);
  assert.ok(world.inspections.some((inspection) => inspection.path === world.configPath && inspection.kind === "file"));
  assert.ok(world.inspections.some((inspection) => inspection.path === dirname(world.configPath) && inspection.kind === "directory"));
}));

void test("on Windows a config owned by Administrators, open to others, or swapped under the handle is unavailable", async () => {
  const variants: readonly ((path: string, honest: NativeFileReading) => NativeFileReading)[] = [
    (path, honest) => honest.kind === "read" && path.endsWith("config.json") ? { ...honest, owner: "BUILTIN\\Administrators" } : honest,
    (path, honest) => honest.kind === "read" && path.endsWith("config.json") ? { ...honest, private: false } : honest,
    (path, honest) => honest.kind === "read" && path.endsWith("config.json") ? { ...honest, identity: { ...honest.identity, fileId: "0000000000000001" } } : honest,
    (path, honest) => honest.kind === "read" && !path.endsWith("config.json") ? { ...honest, private: false } : honest,
    (path, honest) => honest.kind === "read" && path.endsWith("config.json") ? { ...honest, reparse: true } : honest,
    () => ({ kind: "unreadable", reason: "powershell failed" }),
  ];
  for (const variant of variants) {
    await withWorld(async (world) => {
      await world.writeRequest();
      world.answerWith((path, _kind, honest) => variant(path, honest));
      await assert.rejects(readExactReloadConfig(world.environment, () => undefined, world.host), (error: unknown) => error instanceof ExactReloadConfigError && error.cause === "unavailable");
      let invalidated = false;
      const reload = createRequestedReload({ ...world, onConfigUnavailable: () => { invalidated = true; },
        apply: () => assert.fail("Unreadable config reached registry publication"), onWarning: () => undefined });
      const result = await reload();
      assert.equal(invalidated, result.kind === "refused" && result.cause === "config-unavailable");
    });
  }
});

function deferred() {
  let settle = (): void => undefined;
  const promise = new Promise<void>((resolve) => { settle = resolve; });
  return { promise, settle };
}

/** Settles once `count` calls have been made, so a test waits on the calls rather than on time. */
function counter(count: number) {
  const reached = deferred();
  let calls = 0;
  return { reached: reached.promise, calls: () => calls, record: () => { calls += 1; if (calls === count) reached.settle(); } };
}

type FakeWatch = { directory: string; onEntry: (name: string | null) => void; onError: (error: unknown) => void; closed: boolean };

function fakeWatcher(failRecreation = false) {
  const watches: FakeWatch[] = [];
  const made: string[] = [];
  const stopped: unknown[] = [];
  return {
    watches, made, stopped,
    options: {
      platform: "win32" as const,
      makeDirectory: (path: string) => { made.push(path); return Promise.resolve(); },
      watch: (directory: string, onEntry: (name: string | null) => void, onError: (error: unknown) => void) => {
        if (failRecreation && watches.length > 0) throw new Error("the request directory is gone");
        const watch: FakeWatch = { directory, onEntry, onError, closed: false };
        watches.push(watch);
        return { close: () => { watch.closed = true; } };
      },
      onStopped: (error: unknown) => { stopped.push(error); },
    },
  };
}

void test("the sidecar on win32 reconciles once at start, then when a reload request appears, with no signal", () => withWorld(async (world) => {
  const fake = fakeWatcher();
  const runs = counter(2);
  const trigger = await startRegistryReloadTrigger(world.environment, () => { runs.record(); return Promise.resolve(); }, fake.options);
  assert.ok(trigger !== undefined);
  assert.equal(runs.calls(), 1);
  assert.deepEqual(fake.made, [world.paths.root]);
  assert.deepEqual(fake.watches.map((watch) => watch.directory), [world.paths.root]);
  const watch = fake.watches[0]!;
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  watch.onEntry(`request.json.${process.pid}.${randomUUID()}.tmp`);
  watch.onEntry(world.attemptId);
  assert.equal(runs.calls(), 1);
  watch.onEntry("request.json");
  await runs.reached;
  trigger.close();
  assert.equal(watch.closed, true);
}));

void test("requests that land during a reconcile run exactly one more after it", () => withWorld(async (world) => {
  const fake = fakeWatcher();
  const gates = [deferred(), deferred()];
  let started = 0;
  const finished = deferred();
  const trigger = await startRegistryReloadTrigger(world.environment, async () => {
    const gate = gates[started]!;
    started++;
    await gate.promise;
    if (started === 2) finished.settle();
  }, fake.options);
  const watch = fake.watches[0]!;
  watch.onEntry("request.json");
  watch.onEntry("request.json");
  watch.onEntry("request.json");
  assert.equal(started, 1);
  gates[0]!.settle();
  gates[1]!.settle();
  await finished.promise;
  assert.equal(started, 2);
  trigger?.close();
}));

void test("a failed reconcile does not stop later ones", () => withWorld(async (world) => {
  const fake = fakeWatcher();
  const runs = counter(2);
  const failures: unknown[] = [];
  await startRegistryReloadTrigger(world.environment, () => {
    runs.record();
    return runs.calls() === 1 ? Promise.reject(new Error("first reconcile broke")) : Promise.resolve();
  }, { ...fake.options, onError: (error) => failures.push(error) });
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  fake.watches[0]!.onEntry("request.json");
  await runs.reached;
  assert.equal(failures.length, 1);
}));

void test("a watcher that fails is recreated, and the requests it may have missed are reconciled", () => withWorld(async (world) => {
  const fake = fakeWatcher();
  const runs = counter(2);
  const errors: unknown[] = [];
  const trigger = await startRegistryReloadTrigger(world.environment, () => { runs.record(); return Promise.resolve(); }, { ...fake.options, onError: (error) => errors.push(error) });
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  fake.watches[0]!.onError(new Error("watch handle closed"));
  await runs.reached;
  assert.equal(fake.watches.length, 2);
  assert.equal(fake.watches[0]!.closed, true);
  assert.equal(fake.watches[1]!.closed, false);
  assert.equal(errors.length, 1);
  assert.deepEqual(fake.stopped, []);
  trigger?.close();
  assert.equal(fake.watches[1]!.closed, true);
}));

void test("a watcher that cannot be recreated is reported as stopped", () => withWorld(async (world) => {
  const fake = fakeWatcher(true);
  await startRegistryReloadTrigger(world.environment, () => Promise.resolve(), fake.options);
  fake.watches[0]!.onError(new Error("watch handle closed"));
  assert.equal(fake.stopped.length, 1);
  assert.match(String(fake.stopped[0]), /the request directory is gone/u);
}));

void test("the real directory watch fires on a request moved into place", () => withWorld(async (world) => {
  const runs = counter(2);
  const trigger = await startRegistryReloadTrigger(world.environment, () => { runs.record(); return Promise.resolve(); }, { platform: "win32" });
  try {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    const temporary = `${world.paths.requestPath}.${process.pid}.tmp`;
    // Native watch registration can miss the first rename; keep writing until a watch event is observed.
    while (runs.calls() < 2) {
      await writeFile(temporary, "{}\n", { mode: 0o600 });
      await rename(temporary, world.paths.requestPath);
    }
    await runs.reached;
  } finally { trigger?.close(); }
}));

/** The reload a Windows request asks for, with the registry application counted instead of run. */
function requestedReload(world: World, outcomes: FleetReloadOutcome[] = [applied]) {
  const applications: unknown[] = [];
  const reconcile = createRequestedReload({
    environment: world.environment, releaseDigest: world.releaseDigest, host: world.host, onWarning: () => undefined,
    apply: (config) => { applications.push(config); return Promise.resolve(outcomes[Math.min(applications.length - 1, outcomes.length - 1)]!); },
  });
  const receipt = async () => {
    const names = await readdir(world.paths.directory);
    return names.includes("result.json") ? JSON.parse(await readFile(world.paths.resultPath, "utf8")) as Record<string, unknown> : undefined;
  };
  return { reconcile, applications, receipt };
}

void test("a matching Windows request applies the registry once and answers with its outcome", () => withWorld(async (world) => {
  await world.writeRequest();
  const reload = requestedReload(world);
  assert.deepEqual(await reload.reconcile(), { kind: "applied", outcome: applied, status: { kind: "reported" } });
  assert.equal(reload.applications.length, 1);
  assert.equal((await reload.receipt())?.outcome, "applied");
}));

void test("a request for another process applies nothing and answers that it was not applied", () => withWorld(async (world) => {
  // The reviewer's case: a valid candidate config is published, and the request names the wrong pid.
  await world.writeRequest(process.pid + 100_000);
  const reload = requestedReload(world);
  const result = await reload.reconcile();
  assert.equal(result.kind, "refused");
  assert.equal(result.kind === "refused" ? result.cause : undefined, "request-mismatch");
  assert.equal(reload.applications.length, 0);
  assert.deepEqual(await reload.receipt(), { version: 1, attemptId: world.attemptId, configDigest: world.configDigest, pid: process.pid, releaseDigest: world.releaseDigest, outcome: "unavailable" });
}));

void test("a request that fails the owner and access-list check applies nothing and writes nothing", () => withWorld(async (world) => {
  // The reviewer's other case: the request file has an unsafe access list.
  await world.writeRequest();
  world.answerWith((path, _kind, honest) => honest.kind === "read" && path === world.paths.requestPath ? { ...honest, private: false } : honest);
  const reload = requestedReload(world);
  assert.deepEqual(await reload.reconcile(), { kind: "refused", cause: "request-unreadable" });
  assert.equal(reload.applications.length, 0);
  assert.equal(await reload.receipt(), undefined);
}));

void test("one request is applied at most once, and its answer is the application that ran", () => withWorld(async (world) => {
  await world.writeRequest();
  // The reviewer's case: the first commit fails; a duplicate notification must not apply it again.
  const reload = requestedReload(world, [{ kind: "refused", reason: "commit failed", cause: "commit" }, applied]);
  assert.equal((await reload.reconcile()).kind, "applied");
  assert.deepEqual(await reload.reconcile(), { kind: "already-handled" });
  assert.equal(reload.applications.length, 1);
  assert.equal((await reload.receipt())?.outcome, "commit");
}));

void test("a request already answered before this process started is not applied again", () => withWorld(async (world) => {
  await world.writeRequest();
  await requestedReload(world).reconcile();
  const restarted = requestedReload(world);
  assert.deepEqual(await restarted.reconcile(), { kind: "already-handled" });
  assert.equal(restarted.applications.length, 0);
}));
