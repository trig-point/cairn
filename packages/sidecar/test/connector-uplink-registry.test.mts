import assert from "node:assert/strict";
import test from "node:test";
import {
MemoryRevocationStore,
RevocableMachineRegistry,machineSecretHash,
type RegistrySnapshot
} from "../src/connector-uplink/registry.ts";

const NODE_A_SECRET = "secret-for-node-a-here";
const NODE_B_SECRET = "secret-for-node-b-here";

function snapshotOf(
  generation: number,
  admitted: readonly Readonly<{ nodeId: string; secret: string; credentialGeneration: number }>[],
  revokedSecrets: readonly string[] = [],
): RegistrySnapshot {
  return {
    generation,
    admitted: admitted.map((row) => ({
      nodeId: row.nodeId,
      secretHash: machineSecretHash(row.secret),
      credentialGeneration: row.credentialGeneration,
    })),
    revokedHashes: revokedSecrets.map((secret) => machineSecretHash(secret)),
  };
}

import { PendingJoinStore } from "../src/connector-uplink/pending-joins.ts";
import { MachineRegistryReloader } from "../src/connector-uplink/registry-reload.ts";
import { joinComparisonValue } from "@cairn/contract/fleet-revocation";
import { JoinTestClock } from "./connector-uplink-harness.mts";
import { withTestDeadline } from "./helpers.mts";
import { createJoinAdmitter } from "../src/connector-uplink/join-admission.ts";
const JOIN_FRAME = { type: "connector.join", protocolVersion: 29, nodeId: "node-a", machineName: "Machine A", os: "linux" } as const;

void test("admission phases clear after a timeout without a matching registry entry", async () => {
  const clock = new JoinTestClock();
  const diagnostics: string[] = [];
  const registry = new RevocableMachineRegistry();
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<(phase: "checking" | "reloading" | "proving") => void>();
  const completed = Promise.withResolvers<unknown>();
  const store = new PendingJoinStore(registry, clock.clock, (line) => diagnostics.push(line), async (_request, _secret, onPhase) => {
    started.resolve((phase) => onPhase?.(phase));
    await release.promise;
    return { status: "failed", reason: "Admission timed out" };
  });
  store.subscribeResults(completed.resolve);
  const hash = machineSecretHash(NODE_A_SECRET);
  await store.submit(hash, JOIN_FRAME);
  const requestId = store.snapshot().requests[0]!.requestId;
  await store.answer(requestId, "approve");
  assert.equal((await store.submit(hash, JOIN_FRAME) as { phase: string }).phase, "queued");
  const run = store.admit(requestId, NODE_A_SECRET);
  const report = await started.promise;
  try {
    for (const phase of ["checking", "reloading", "proving"] as const) {
      report(phase);
      await clock.advance(2_001);
      assert.equal((await store.submit(hash, JOIN_FRAME) as { phase: string }).phase, phase);
      assert.ok(diagnostics.some((line) => line.startsWith(new Date(clock.clock.now() - 2_001).toISOString()) && line.includes(`join ${phase} requestId=${requestId}`)));
    }
  } finally { release.resolve(); await run; }
  assert.deepEqual(await withTestDeadline(completed.promise, "admission timeout"), { type: "fleet.join.result", joinRequestId: requestId, status: "failed", reason: "Admission timed out" });
  const reset = await store.submit(hash, JOIN_FRAME);
  assert.equal(reset.kind, "pending");
  assert.equal("phase" in reset, false);
  assert.notEqual(store.snapshot().requests[0]!.requestId, requestId);
});

void test("join decisions are single use and admission releases the mutation queue", async () => {
  for (const [decision, expected] of [["approve", "approved"], ["deny", "join-refused"]] as const) {
    const clock = new JoinTestClock();
    let admissions = 0;
    const store = new PendingJoinStore(new RevocableMachineRegistry(), clock.clock, () => undefined, async () => { admissions++; await store.reconcile(); return { status: "admitted" }; });
    const hash = machineSecretHash(NODE_A_SECRET);
    await store.submit(hash, JOIN_FRAME);
    const requestId = store.snapshot().requests[0]!.requestId;
    const names: string[][] = [];
    const unsubscribe = store.subscribe(({ requests }) => names.push(...requests.map(({ requestId, machineName }) => [requestId, machineName])));
    await clock.advance(2_001);
    assert.equal((await store.submit(hash, { ...JOIN_FRAME, machineLabel: "New label" })).kind, "pending");
    unsubscribe();
    assert.deepEqual(names, [[requestId, JOIN_FRAME.machineName], [requestId, "New label"]]);
    const answers = await Promise.all([store.answer(requestId, decision), store.answer(requestId, decision)]);
    assert.deepEqual(answers, [{ status: decision === "approve" ? "approved" : "denied" }, { status: "failed", reason: "Request already answered" }]);
    assert.deepEqual(store.snapshot().requests, []);
    assert.equal((await store.submit(machineSecretHash(NODE_A_SECRET), { ...JOIN_FRAME, machineName: "New label" })).kind, expected);
    if (decision === "approve") await withTestDeadline(store.admit(requestId, NODE_A_SECRET), "admission without queue deadlock");
    assert.equal(admissions, decision === "approve" ? 1 : 0);
    await clock.advance(600_001);
    await store.submit(machineSecretHash(NODE_A_SECRET), JOIN_FRAME);
    assert.equal(store.snapshot().requests.length, 1);
    assert.notEqual(store.snapshot().requests[0]?.requestId, requestId);
  }
});

void test("expired and sealed join answers cannot authorize admission", async () => {
  for (const [state, reason] of [["expired", "Request expired"], ["sealed", "Host unavailable"]] as const) {
    const clock = new JoinTestClock();
    const store = new PendingJoinStore(new RevocableMachineRegistry(), clock.clock, () => undefined, () => Promise.resolve({ status: "admitted" }));
    await store.submit(machineSecretHash(NODE_A_SECRET), JOIN_FRAME);
    const requestId = store.snapshot().requests[0]!.requestId;
    if (state === "expired") await clock.advance(600_001); else await store.seal();
    assert.deepEqual(await store.answer(requestId, "approve"), { status: "failed", reason });
  }
});

void test("only proven CLI admission succeeds and all other process results fail", async () => {
  for (const [exitCode, stdout, timedOut, expected, elapsed, refusal] of [[0, '{"status":"admitted"}', false, "admitted", 0], [0, "", false, "failed", 0], [0, '{"status":"repaired"}', false, "failed", 0], [1, '{"status":"admitted"}', false, "failed", 0], [null, "", true, "failed", 0], [0, '{"status":"admitted"}', false, "admitted", 70_000], [1, '{"status":"failed","reason":"Admission failed","refusal":"Unsafe protected file"}', false, "failed", 0, "Unsafe protected file"], [1, '{"status":"failed","refusal":"/private/config.json: secret"}', false, "failed", 0]] as const) {
    const clock = new JoinTestClock();
    const admit = createJoinAdmitter("research", (command, ceilingMilliseconds = 65_000) => new Promise((resolve) => {
      const cancel = clock.clock.timer(() => resolve({ exitCode: null, stdout: "", timedOut: true }), ceilingMilliseconds);
      clock.clock.timer(() => { cancel(); resolve({ exitCode, stdout, timedOut }); }, elapsed);
      if (elapsed > 0) {
        const request = JSON.parse(command.input) as { runBudgetMilliseconds: number };
        assert.deepEqual([request.runBudgetMilliseconds, ceilingMilliseconds], [240_000, 305_000]);
      }
    }));
    const result = admit({ ...JOIN_FRAME, requestId: "a".repeat(32), comparisonValue: "aaaa-aaaa-aaaa-aaaa", firstSeen: "2026-11-03T08:00:00.000Z", lastSeen: "2026-11-03T08:00:00.000Z" }, NODE_A_SECRET);
    await clock.advance(elapsed);
    const reason = timedOut ? "Admission timed out" : exitCode !== 0 ? "Admission failed" : "Admission unconfirmed";
    assert.deepEqual(await result, expected === "admitted" ? { status: "admitted" } : { status: "failed", reason, ...(refusal === undefined ? {} : { refusal }) });
  }
});

void test("pending publication reconciles admitted and revoked hashes", async () => {
  for (const revoked of [false, true]) {
    const registry = new RevocableMachineRegistry();
    const memory = new MemoryRevocationStore();
    const pending = new PendingJoinStore(registry);
    await pending.submit(machineSecretHash(NODE_A_SECRET), JOIN_FRAME);
    await pending.submit(machineSecretHash(NODE_B_SECRET), JOIN_FRAME);
    if (revoked) await memory.commit(snapshotOf(0, [{ nodeId: "node-a", secret: NODE_A_SECRET, credentialGeneration: 0 }]));
    const reloader = new MachineRegistryReloader({ registry, store: memory,
      effects: { removeMachine() {}, closeRevokedLegs() {}, addMachine() {} },
      readCredential: () => Promise.resolve({ nodeId: "node-a", secret: NODE_A_SECRET }),
      onDiagnostic: () => undefined, onPublished: () => pending.reconcile(),
    });
    assert.equal((await reloader.reload(revoked ? [] : [{ nodeId: "node-a", credentialPath: "node-a.json" }])).kind, "applied");
    assert.equal(pending.snapshot().requests.length, 1);
    assert.equal(pending.snapshot().requests[0]?.comparisonValue, joinComparisonValue(NODE_B_SECRET));
  }
});
