import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { GOOGLE_LIMITS_ASK_AGAIN_MS, museLimitsFileSchema } from "@cairn/contract/fleet";
import { createMuseLimits } from "../src/uplink/muse-limits.ts";

function fixture(context: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "cairn-muse-limits-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, "muse-limits.json");
  const probeMs = 12_000;
  const account = "a".repeat(64);
  const target = { id: "b".repeat(64), name: "cliproxyapi", volume: "auth", image: "pin", running: true,
    startedAt: "2026-12-28T18:00:00.000000001Z" };
  let now = Date.parse(target.startedAt);
  const reading = { fiveHour: { percentUsed: 5, resetAt: null }, weekly: { percentUsed: 8, resetAt: null } };
  let calls = 0;
  const diagnostics: string[] = [];
  const reader = (result: "lost" | "refused" | typeof reading = reading) => createMuseLimits(path, () => Promise.resolve({
    account, target, probeMs,
    probe: deadline => {
      calls += 1;
      assert.equal(deadline, now + probeMs);
      return Promise.resolve(result);
    },
  }), message => diagnostics.push(message), () => now);
  return { path, target, probeMs, reader, diagnostics, now: () => now, advance(ms: number) { now += ms; }, calls: () => calls, signal: new AbortController().signal };
}

void test("Muse persists a lost request and a refusal across connector restarts", async (context) => {
  const world = fixture(context);
  assert.equal(await world.reader("lost")(world.signal), "stopped");
  assert.equal(museLimitsFileSchema.parse(JSON.parse(readFileSync(world.path, "utf8"))).status, "pending");
  world.advance(GOOGLE_LIMITS_ASK_AGAIN_MS + world.probeMs);
  assert.equal(await world.reader()(world.signal), "stopped");
  assert.equal(world.calls(), 1);
  world.target.startedAt = "2026-12-28T18:00:00.000000002Z";
  assert.equal(await world.reader("refused")(world.signal), "refused");
  world.advance(GOOGLE_LIMITS_ASK_AGAIN_MS + world.probeMs);
  assert.equal(await world.reader()(world.signal), "refused");
  assert.equal(world.calls(), 2);
  unlinkSync(world.path);
  assert.equal(typeof await world.reader()(world.signal), "object");
});

void test("Muse cooldown starts at the last possible POST time", async (context) => {
  const world = fixture(context);
  const read = world.reader();
  await read(world.signal);
  world.advance(GOOGLE_LIMITS_ASK_AGAIN_MS + world.probeMs - 1);
  await read(world.signal);
  assert.equal(world.calls(), 1);
  world.advance(1);
  await read(world.signal);
  assert.equal(world.calls(), 2);
});

void test("Muse waits for the moved cooldown before probing the destination", async context => {
  const world = fixture(context);
  const until = world.now() + GOOGLE_LIMITS_ASK_AGAIN_MS;
  writeFileSync(world.path, JSON.stringify({ version: 1, status: "moved", until }), { mode: 0o600 });
  const read = world.reader();
  assert.equal(await read(world.signal), "not-asked");
  assert.equal(world.calls(), 0);
  world.advance(GOOGLE_LIMITS_ASK_AGAIN_MS);
  assert.equal(typeof await read(world.signal), "object");
  assert.equal(world.calls(), 1);
});

void test("Muse writes no pending claim when the action lacks probe time", async context => {
  const world = fixture(context);
  const read = world.reader();
  assert.equal(await read(AbortSignal.abort()), "failed");
  for (const remaining of [0, world.probeMs - 1]) {
    assert.equal(await read(world.signal, () => remaining), "failed");
    assert.equal(world.calls(), 0);
    assert.equal(existsSync(world.path), false);
  }
  assert.deepEqual(world.diagnostics, Array<string>(3).fill("Muse usage skipped because the probe budget was too short."));
});
