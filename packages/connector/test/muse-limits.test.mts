import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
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
  const reader = (result: "lost" | "refused" | typeof reading = reading) => createMuseLimits(path, () => Promise.resolve({
    account, target, probeMs,
    probe: deadline => {
      calls += 1;
      assert.equal(deadline, now + probeMs);
      return Promise.resolve(result);
    },
  }), () => undefined, () => now);
  return { path, target, probeMs, reader, advance(ms: number) { now += ms; }, calls: () => calls, signal: new AbortController().signal };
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
