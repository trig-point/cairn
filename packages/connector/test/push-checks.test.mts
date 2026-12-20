import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { join } from "node:path";
import { resolveTaskLedgerPath } from "@cairn/contract/config";
import { countRunningPushChecks, pushCheckSampler, readLocalPushChecks } from "../src/push-checks.ts";

const gateRow = "TASK id=gate-aabbccdd crew=ci kind=gate started_at=1 cap_seen=4 gate_pid=99 workload_pid=unset heartbeat_at=1 heartbeat_ms=1 status=stale,over-cap\n";
const empty = "RUNNING running=0 waiting=0 cap=4\n";
const live = "RUNNING running=1 waiting=0 cap=4\n" + gateRow;

void test("an empty ledger reports known zero", () => {
  assert.deepEqual(countRunningPushChecks(empty), { count: 0, unavailable: null });
});

void test("only running gate registrations count as push checks", () => {
  const mutation = gateRow.replaceAll("gate-aabbccdd", "mutation-aabbccdd").replace("kind=gate", "kind=mutation");
  const waiter = "waiting gate-11223344 crew=ci kind=gate pid=100 since=2026-11-21T00:00:00.000Z kind_cap=unset position=1 ahead=2\n";
  assert.deepEqual(countRunningPushChecks("RUNNING running=2 waiting=1 cap=4\n" + gateRow + mutation + waiter), { count: 1, unavailable: null });
});

void test("a registration reaped by the ledger stops contributing", async () => {
  const snapshots = [live, empty];
  const sampler = pushCheckSampler(() => Promise.resolve(countRunningPushChecks(snapshots.shift() ?? "")));
  await sampler.refresh();
  assert.deepEqual(sampler.current()?.sample, { sequence: 1, count: 1, unavailable: null });
  await sampler.refresh();
  assert.deepEqual(sampler.current()?.sample, { sequence: 2, count: 0, unavailable: null });
});

void test("an unreadable or missing ledger reports unknown without creating a database", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "push-checks-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const environment = { XDG_STATE_HOME: root };
  const path = resolveTaskLedgerPath(environment);
  assert.deepEqual(await readLocalPushChecks(root, context.signal, environment), { count: null, unavailable: "ledger-missing" });
  await assert.rejects(access(path), { code: "ENOENT" });
  await mkdir(path, { recursive: true });
  assert.deepEqual(await readLocalPushChecks(root, context.signal, environment), { count: null, unavailable: "ledger-unreadable" });
});

void test("incomplete or inconsistent ledger output reports unknown", () => {
  for (const output of ["", live.trim(), empty + empty, live.replace("running=1", "running=2"),
    live.replace("kind=gate", "kind=mutation"), live.replace("running=1", "running=2") + gateRow,
    live.replace("waiting=0", "waiting=1") + "waiting gate-aabbccdd\n",
    live.replace("waiting=0", "waiting=1") + "waiting gate-aabbccdd crew=ci kind=gate pid=100 since=2026-11-21T00:00:00.000Z kind_cap=unset position=1 ahead=1\n"]) {
    assert.deepEqual(countRunningPushChecks(output), { count: null, unavailable: "invalid-output" });
  }
});
