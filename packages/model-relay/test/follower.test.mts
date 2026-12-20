import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readRegistrySnapshot, type RegistrySnapshot } from "@cairn/contract/fleet-revocation";
import { RegistryFollower } from "../src/follower.ts";
import { fileSymlinkSkip, linkDirectory } from "../../../test-support/symlink.mts";
import { FLEET_NODE, GATEWAY_NODE, HANG_CEILING_MILLISECONDS, privateDirectory, snapshotOf, StateDocument, StepClock, secretOf } from "./support.mts";

const options = { timeout: HANG_CEILING_MILLISECONDS };

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

async function publish(statePath: string, snapshot: RegistrySnapshot): Promise<void> {
  const temporaryPath = `${statePath}.next`;
  await writeFile(temporaryPath, JSON.stringify({ version: 1, ...snapshot }), { mode: 0o600 });
  await rename(temporaryPath, statePath);
}

void test("the follower picks up each published generation from the real file", options, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "cai2409-follow-"));
  const directory = join(root, "state");
  await privateDirectory(directory);
  const statePath = join(directory, "fleet-revocation.json");
  const clock = new StepClock();
  const follower = new RegistryFollower({ statePath, clock });
  try {
    await publish(statePath, snapshotOf(1, [GATEWAY_NODE, FLEET_NODE]));
    await follower.start();
    assert.equal(follower.admit(secretOf(FLEET_NODE)).kind, "admitted");
    await publish(statePath, snapshotOf(2, [GATEWAY_NODE], [secretOf(FLEET_NODE)]));
    let changes = 0;
    follower.onChange(() => {
      changes += 1;
    });
    clock.advance(1_000);
    while (follower.admit(secretOf(FLEET_NODE)).kind !== "revoked") await settle();
    assert.ok(changes >= 1);
    assert.equal(follower.standing(FLEET_NODE, 1), "revoked");
    assert.equal(follower.standing(GATEWAY_NODE, 2), "admitted");
  } finally {
    follower.stop();
    await rm(root, { recursive: true, force: true });
  }
});

void test("a rolled-back generation is ignored and the last good snapshot ages into stale", options, async () => {
  const clock = new StepClock();
  const document = new StateDocument(snapshotOf(5, [FLEET_NODE]));
  const follower = new RegistryFollower({ statePath: "/unused", clock, read: document.read });
  await follower.start();
  document.commit(snapshotOf(4, [FLEET_NODE, GATEWAY_NODE]));
  for (let second = 0; second < 3; second += 1) {
    clock.advance(1_000);
    await settle();
  }
  assert.equal(follower.admit(secretOf(GATEWAY_NODE)).kind, "unknown");
  clock.advance(1_000);
  assert.equal(follower.admit(secretOf(FLEET_NODE)).kind, "stale");
  assert.equal(follower.standing(FLEET_NODE, 5), "stale");
  follower.stop();
});

void test("a hung read is abandoned so the next one can refresh the state", options, async () => {
  const clock = new StepClock();
  const document = new StateDocument(snapshotOf(1, [FLEET_NODE]));
  const errors: (string | undefined)[] = [];
  const follower = new RegistryFollower({
    statePath: "/unused", clock, read: document.read,
    log: (entry) => { if (entry.event === "registry-read" && entry.outcome === "timeout") errors.push(entry.errorCode); },
  });
  await follower.start();
  document.stalled = true;
  clock.advance(1_000);
  await settle();
  document.stalled = false;
  document.commit(snapshotOf(2, [FLEET_NODE, GATEWAY_NODE]));
  clock.advance(1_000);
  await settle();
  assert.equal(follower.admit(secretOf(GATEWAY_NODE)).kind, "unknown", "the pending read is still inside its timeout");
  clock.advance(1_000);
  await settle();
  assert.deepEqual([follower.admit(secretOf(GATEWAY_NODE)).kind, errors], ["admitted", ["ETIMEDOUT"]]);
  follower.stop();
});

void test("a missing, unreadable or malformed document never admits anyone", options, async () => {
  for (const kind of ["missing", "unreadable", "malformed"] as const) {
    const clock = new StepClock();
    const read = kind === "missing" ? {} : { read: () => Promise.resolve({ kind }) };
    const failures: (string | undefined)[][] = [];
    const follower = new RegistryFollower({
      statePath: join(tmpdir(), randomUUID(), "fleet-revocation.json"), clock, registryHost: { platform: "darwin" }, ...read,
      log: (entry) => { if (entry.event === "registry-read") failures.push([entry.outcome, entry.errorCode]); },
    });
    await follower.start();
    assert.deepEqual([follower.admit(secretOf(FLEET_NODE)).kind, failures], ["stale", [[kind, kind === "missing" ? "ENOENT" : undefined]]]);
    follower.stop();
  }
});

void test("on Windows the reader skips POSIX owner and mode checks but still refuses links", options, async (context) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "cai2409-win32-"));
  const directory = join(root, "state");
  await mkdir(directory, { mode: 0o755 });
  await chmod(directory, 0o755);
  const statePath = join(directory, "fleet-revocation.json");
  try {
    await writeFile(statePath, JSON.stringify({ version: 1, ...snapshotOf(1, [FLEET_NODE]) }), { mode: 0o644 });
    await chmod(statePath, 0o644);
    assert.equal((await readRegistrySnapshot(statePath, "darwin")).kind, "unreadable");
    assert.equal((await readRegistrySnapshot(statePath, "win32")).kind, "present");
    await context.test("a file link", { skip: fileSymlinkSkip }, async () => {
      const linkPath = join(directory, "linked.json");
      await symlink(statePath, linkPath);
      assert.equal((await readRegistrySnapshot(linkPath, "win32")).kind, "unreadable");
    });
    const linkedDirectory = join(root, "linked-state");
    await linkDirectory(directory, linkedDirectory);
    assert.equal((await readRegistrySnapshot(join(linkedDirectory, "fleet-revocation.json"), "win32")).kind, "unreadable");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test("a poll result at its deadline is discarded before the timer callback", options, async () => {
  let now = 0;
  const clock = { now: () => now, setTimeout: () => undefined, clearTimeout: () => undefined };
  const reading = Promise.withResolvers<Awaited<ReturnType<typeof readRegistrySnapshot>>>();
  const outcomes: string[] = [];
  const follower = new RegistryFollower({
    statePath: "/unused", clock, read: () => reading.promise,
    log: entry => { if (entry.event === "registry-read") outcomes.push(entry.outcome); },
  });
  try {
    const started = follower.start();
    const repeated = follower.start();
    assert.equal(await Promise.race([repeated.then(() => "ready"), settle().then(() => "waiting")]), "waiting");
    now = 2_000;
    reading.resolve({ kind: "present", snapshot: snapshotOf(1, [FLEET_NODE]) });
    await Promise.all([started, repeated]);
    assert.deepEqual([follower.admit(secretOf(FLEET_NODE)).kind, outcomes], ["stale", ["timeout"]]);
  } finally { follower.stop(); }
});
