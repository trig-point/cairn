import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import assert from "node:assert/strict";
import filesystem from "node:fs/promises";
import { chmod, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { withSharedPowerShell } from "@cairn/host-service";
import { gatewayCleanupPaths } from "@cairn/contract/fleet";
import { waitForRevokeCleanup } from "../src/revoke-cleanup.ts";
import type { OwnedSidecar } from "../src/admission-service.ts";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
import { fingerprint, cleanupIdentity as identity, gatewayCleanupStatus as status, publishGatewayCleanup as publish } from "./gateway-cleanup-fixture.mts";
const sandbox = (body: (statePath: string) => Promise<void>): Promise<void> => withSharedPowerShell(async () => {
  const root = await realpath(await privateTempDirectory(join(tmpdir(), "cleanup-reader-")));
  try { await mkdir(join(root, "private"), { mode: 0o700 }); await body(join(root, "private", "registry.json")); }
  finally { await rm(root, { recursive: true, force: true }); }
});
class CleanupClock extends SteppedAdmissionClock {
  public budget = 0;
  public waits = 0;
  public onWait?: () => Promise<number>;
  public override schedule(callback: () => void, duration: number): () => void { this.budget = duration; return super.schedule(callback, duration); }
  public override async wait(_duration: number, signal: AbortSignal): Promise<void> {
    this.waits++;
    await super.wait(await this.onWait?.() ?? this.budget, signal);
  }
}
function inputs(statePath: string) {
  const abort = new AbortController();
  return { statePath, gatewayNodeId: "gateway", nodeId: "member", generation: 8, admittedCount: 3, balancers: [] as const,
    inspect: () => Promise.resolve({ loaded: true, running: true, pid: identity.pid } as OwnedSidecar), signal: abort.signal,
    clock: new CleanupClock(), abort,
  };
}

void test("stale, empty, malformed, missing and unsafe status cannot confirm cleanup", async (context) => sandbox(async (statePath) => {
  const valid = status();
  const cases: unknown[] = [null, {}, { ...valid, generation: 7 }, { ...valid, incarnation: "old-instance" },
    { ...valid, pid: 99 }, { ...valid, gatewayNodeId: "other" }, { ...valid, admitted: ["gateway", "member"] }, { ...valid, admitted: ["host"] },
    { ...valid, result: { claude: { available: true, keys: [], cleanup: [] } } },
  ];
  for (const value of cases) {
    await publish(statePath, value);
    assert.equal((await waitForRevokeCleanup(inputs(statePath))).confirmed, false);
  }
  await publish(statePath, valid);
  await writeFile(gatewayCleanupPaths(statePath).status, "{");
  assert.equal((await waitForRevokeCleanup(inputs(statePath))).confirmed, false);
  await rm(gatewayCleanupPaths(statePath).status);
  const missing = await waitForRevokeCleanup({ ...inputs(statePath), restartedPid: identity.pid });
  assert.match(missing.reason!, /the restarted sidecar has recorded no key pass; check gateway machine gateway/u);
  const mismatched = await waitForRevokeCleanup({ ...inputs(statePath), restartedPid: identity.pid + 1 });
  assert.match(mismatched.reason!, /Sidecar service and instance disagree/u);
  await publish(statePath, valid);
  await context.test("POSIX mode", { skip: process.platform === "win32" ? "Windows ACLs do not implement POSIX mode bits" : false }, async () => {
    await chmod(gatewayCleanupPaths(statePath).status, 0o644);
    assert.equal((await waitForRevokeCleanup(inputs(statePath))).confirmed, false);
  });
}));

void test("cleanup requires independent store absence and live rejection for each balancer", async () => sandbox(async (statePath) => {
  for (const [claudeRejected, codexRejected, wrongClaude, wrongCodex] of [
    [true, true, false, false], [false, true, false, false], [true, false, false, false],
    [true, true, true, false], [true, true, false, true], [true, true, true, true],
  ]) {
    const value = status();
    const result = { ...value.result, claude: { available: true as const, keys: [], cleanup: [{ nodeId: wrongClaude ? "other" : "member", fingerprint, storeAbsent: true, liveRejected: claudeRejected }] },
      codex: { available: true as const, keys: [], cleanup: [{ nodeId: wrongCodex ? "other" : "member", fingerprint, storeAbsent: true, liveRejected: codexRejected }] } };
    await publish(statePath, { ...value, result });
    const outcome = await waitForRevokeCleanup(inputs(statePath));
    assert.equal(outcome.confirmed, claudeRejected && codexRejected && !wrongClaude && !wrongCodex);
    if (!outcome.confirmed) assert.match(outcome.reason!, wrongClaude && wrongCodex ? /^No gateway key observed for member/u : new RegExp(fingerprint));
  }
  const value = status();
  for (const claude of [{ available: false, cleanup: [{ nodeId: "member", fingerprint, reason: "unavailable" }] },
    { ...value.result.claude, cleanup: [{ nodeId: "member", fingerprint, storeAbsent: true, reason: "probe-unknown" }] },
    { ...value.result.claude, cleanup: [{ nodeId: "member", fingerprint, storeAbsent: true, liveRejected: true, reason: "fingerprint-reappeared" }] },
    { ...value.result.claude, cleanup: [{ nodeId: "member", fingerprint: "b".repeat(64), storeAbsent: true, liveRejected: true }] },
    { ...value.result.claude, keys: [{ nodeId: "member", fingerprint, accepted: true }] },
    { ...value.result.claude, failure: "delete-unconfirmed" }]) {
    await publish(statePath, { ...value, result: { ...value.result, claude } });
    const outcome = await waitForRevokeCleanup(inputs(statePath));
    assert.equal(outcome.confirmed, false); assert.match(outcome.reason!, /claude a{64}/u);
  }
}));

void test("Gemini cleanup requires a matching observation for every known key", async () => sandbox(async (statePath) => {
  const legacy = status().result;
  const observed = { nodeId: "member", fingerprint, storeAbsent: true, liveRejected: true };
  const gemini = { available: true, keys: [], cleanup: [observed] };
  await publish(statePath, { ...status(), result: { expected: ["gemini"], gemini } });
  assert.deepEqual(await waitForRevokeCleanup(inputs(statePath)), { confirmed: true });

  for (const cleanup of [[], [{ ...observed, liveRejected: false }], [{ ...observed, nodeId: "other" }]]) {
    await publish(statePath, { ...status(), result: { ...legacy, expected: ["claude", "codex", "gemini"], gemini: { ...gemini, cleanup } } });
    const outcome = await waitForRevokeCleanup(inputs(statePath));
    assert.equal(outcome.confirmed, false);
    assert.match(outcome.reason!, /gemini [a-f0-9]{64}: removal unconfirmed/u);
  }

  await publish(statePath, { ...status(), result: { expected: ["gemini"], gemini: { ...gemini, cleanup: [] } } });
  const noRecord = await waitForRevokeCleanup(inputs(statePath));
  assert.equal(noRecord.confirmed, false);
  assert.match(noRecord.reason!, /Gemini cleanup unconfirmed/u);

  await publish(statePath, { ...status(), result: { ...legacy, gemini } });
  assert.match((await waitForRevokeCleanup(inputs(statePath))).reason!, /gemini missing from expected balancers/u);
}));

void test("budget lets the gateway reconnect, finish queued work and make a key pass", async (context) => sandbox(async (statePath) => {
  await publish(statePath, { ...status(), incarnation: "old" });
  const setup = inputs(statePath);
  setup.clock.onWait = async () => { await publish(statePath, status()); return 4 * 45_000; };
  assert.equal((await waitForRevokeCleanup(setup)).confirmed, true);
  assert.equal(setup.clock.waits, 1); assert.equal(setup.clock.budget, (setup.admittedCount + 2) * 50_000 + 60_000);

  await context.test("cleanup stops only on terminal receipt failures", async () => {
    const valid = status();
    const gemini = { ...valid.result.claude! };
    const complete = { ...valid.result, expected: ["claude", "codex", "gemini"], gemini };
    for (const [result, terminal, diagnostic] of [
      [valid.result, true, /gemini missing/u],
      [{ ...complete, claude: { available: true, keys: [], cleanup: [{ nodeId: "member", fingerprint, reason: "raw-key-unavailable" }] } }, true, /claude: raw-key-unavailable/u],
      [{ ...complete, claude: { ...gemini, cleanup: [] }, codex: { ...gemini, cleanup: [] }, gemini: { ...gemini, cleanup: [] } }, true, /No gateway key observed/u],
      [{ ...complete, expected: undefined }, false, /Expected balancers missing/u],
      [{ ...complete, gemini: { available: false, cleanup: [{ nodeId: "member", fingerprint, reason: "unavailable" }] } }, false, /gemini/u],
      [{ ...complete, gemini: { ...gemini, cleanup: [{ nodeId: "member", fingerprint, reason: "fingerprint-reappeared" }] } }, false, /gemini/u],
    ] as const) {
      await publish(statePath, { ...valid, result });
      const setup = inputs(statePath);
      setup.clock.onWait = async () => { await publish(statePath, { ...valid, result: complete }); return 500; };
      const outcome = await waitForRevokeCleanup({ ...setup, balancers: ["claude", "codex", "gemini"] });
      assert.equal(outcome.confirmed, !terminal, String(diagnostic));
      assert.equal(setup.clock.waits, terminal ? 0 : 1, String(diagnostic));
      if (terminal) assert.match(outcome.reason!, diagnostic);
    }
  });

  await context.test("a receipt read at the deadline cannot confirm cleanup", async () => {
    await publish(statePath, status());
    const setup = inputs(statePath);
    let reads = 0;
    const outcome = await waitForRevokeCleanup({ ...setup, inspect: async () => {
      if (++reads === 2) setup.clock.step(setup.clock.budget);
      return setup.inspect();
    }, clock: { now: () => setup.clock.now(), wait: setup.clock.wait.bind(setup.clock),
      schedule: (_callback, budget) => { setup.clock.budget = budget; return () => {}; },
    } });
    assert.equal(reads, 2);
    assert.equal(outcome.confirmed, false);
    assert.equal(setup.clock.waits, 0);
  });

  await context.test("cleanup returns at the deadline while the receipt read is still pending", async (pendingTest) => {
    await publish(statePath, status());
    const setup = inputs(statePath);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const statusPath = gatewayCleanupPaths(statePath).status;
    const open = filesystem.open;
    const paused = pendingTest.mock.method(filesystem, "open", async (...args: Parameters<typeof open>) => {
      if (args[0] !== statusPath) return open(...args);
      started.resolve();
      await release.promise;
      throw Object.assign(new Error("Receipt unavailable"), { code: "ENOENT" });
    });
    syncBuiltinESMExports();
    const result = waitForRevokeCleanup(setup);
    try {
      await started.promise;
      setup.clock.step(setup.clock.budget);
      // Give the cancellation microtasks a turn while the file read stays paused.
      const outcome = await Promise.race([result, nextTurn(undefined)]);
      assert.equal(outcome?.confirmed, false);
    } finally {
      release.resolve();
      await result;
      paused.mock.restore();
      syncBuiltinESMExports();
    }
  });
}));
