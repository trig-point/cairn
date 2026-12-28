import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { MUSE_READ_EVERY_MS, type MuseReading } from "@cairn/contract/fleet";
import { createMuseUsage } from "../src/connector-uplink/muse-usage.ts";

const start = Date.parse("2026-12-27T00:00:00.000Z");
const at = (offset: number) => new Date(start + offset).toISOString();
const reading = (measured: number, percentUsed: number): MuseReading => ({
  status: "read", tier: "Muse Code Max Usage", measuredAt: at(measured),
  fiveHour: { percentUsed, resetAt: at(3 * MUSE_READ_EVERY_MS) }, weekly: { percentUsed: 26, resetAt: at(100 * MUSE_READ_EVERY_MS) },
});

function host() {
  const world = { now: 0, asked: [] as string[], answers: new Map<string, MuseReading>() };
  const read = createMuseUsage({
    machines: () => [{ nodeId: "a", name: "alpha" }, { nodeId: "b", name: "beta" }],
    dispatch: (nodeId) => {
      world.asked.push(nodeId);
      return Promise.resolve(world.answers.get(nodeId) ?? { status: "unavailable", reason: "not-installed" });
    },
    clock: () => ({ wallMs: start + world.now, monotonicMs: world.now }),
  });
  const settled = async () => {
    read();
    await setImmediate();
    return read();
  };
  return { world, read, settled };
}

void test("the plan is read at most every 30 minutes, also when every machine failed", async () => {
  const { world, settled } = host();
  world.answers.set("b", { status: "unavailable", reason: "signed-out" });
  assert.deepEqual(await settled(), { status: "unavailable", reason: "signed-out" });
  world.now = MUSE_READ_EVERY_MS - 1;
  await settled();
  assert.deepEqual(world.asked, ["a", "b"]);
  world.now = MUSE_READ_EVERY_MS;
  await settled();
  assert.deepEqual(world.asked, ["a", "b", "a", "b"]);
});

void test("the newest Muse reading of two machines wins and names its machine", async () => {
  const { world, settled } = host();
  world.answers.set("a", reading(0, 2));
  assert.equal((await settled() as { machine: string }).machine, "alpha");
  world.now = MUSE_READ_EVERY_MS;
  world.answers.delete("a");
  world.answers.set("b", reading(MUSE_READ_EVERY_MS, 9));
  const newer = await settled();
  assert.ok(newer.status === "read" && newer.machine === "beta" && newer.fiveHour.status === "available" && newer.fiveHour.percentUsed === 9);
  world.now = 2 * MUSE_READ_EVERY_MS;
  world.asked.length = 0;
  world.answers.set("b", reading(1, 5));
  const kept = await settled();
  assert.deepEqual(world.asked, ["b"]);
  assert.equal(kept.status === "read" ? kept.measuredAt : undefined, at(MUSE_READ_EVERY_MS));
});

void test("a failed round keeps the last Muse reading as stale and drops a window that has reset", async () => {
  const { world, settled } = host();
  world.answers.set("a", reading(0, 2));
  await settled();
  world.now = 3 * MUSE_READ_EVERY_MS;
  world.answers.clear();
  const old = await settled();
  assert.ok(old.status === "read" && old.stale);
  assert.deepEqual(old.fiveHour, { status: "unavailable" });
  assert.equal(old.weekly.status === "available" && old.weekly.stale, true);
});
