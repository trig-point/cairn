import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { deriveCorpusLaunch, corpusControlInvocation } from "../src/corpus-launch.ts";
import type { RunLock } from "@cairn/host-service";
import { runMcpCommand, withCorpusPublicationLock } from "../src/mcp-command.ts";
import { MuxPreparationError } from "../src/mcp-mux-runtime.ts";
import { readCorpusRestartReceipt, validateCorpusRestartReceipt, type CorpusRestartReceipt } from "../src/corpus-restart-receipt.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { BUNDLE, NEXT_BUNDLE, NEXT_STAMP, buildRelease, restartScene, type CorpusStatus } from "./support/corpus-restart-scene.mts";
import { waitForCorpusDaemonExit } from "./support/corpus-launch-fixture.mts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS,
  skip: process.platform !== "darwin" || process.arch !== "arm64" ? "Pinned mux is qualified only on darwin/arm64" : false };

// The daemon admits a suffixed sibling for a reconnecting client at any moment, so owners are judged by ID family.
const family = (id: string): string => id.replace(/-r[1-9][0-9]*$/u, "");
type Row = CorpusStatus["servers"][number];
const served = (rows: readonly Row[], ids: readonly string[]): boolean => ids.every(id => rows.some(row => family(row.server_id) === id && row.materialization_state === "READY" && row.upstream_live));
const ownerPair = (id: string, generation: string): string => JSON.stringify([id, generation]);
const ownerPairs = (rows: readonly Row[]): string[] => rows.map(row => ownerPair(row.server_id, row.owner_generation)).toSorted();

function assertReleasedLockPreservedOwners(
  initial: CorpusStatus, before: CorpusStatus, after: CorpusStatus, reconnected: CorpusStatus, deployReceipt: CorpusRestartReceipt,
): void {
  const details = JSON.stringify({ initial, before, after, reconnected, deployReceipt });
  assert.equal(initial.servers.length, 1, details);
  const original = initial.servers[0]!;
  assert.equal(original.session_count, 1, details);
  const selected = deployReceipt.selected.find(owner => owner.id === original.server_id && owner.oldGeneration === original.owner_generation);
  assert.ok(selected?.replacement, details);
  const replacement = ownerPair(selected.replacement.id, selected.replacement.generation);
  const attached = reconnected.servers.filter(row => row.session_count > 0);
  assert.equal(attached.length, 1, details);
  const sessionOwner = attached[0]!;
  assert.equal(sessionOwner.session_count, original.session_count, details);
  assert.equal(sessionOwner.materialization_state, "READY", details);
  assert.equal(sessionOwner.upstream_live, true, details);
  const fallbacks = reconnected.shim_reconnect_fallback_spawned - initial.shim_reconnect_fallback_spawned;
  assert.ok(fallbacks === 0 || fallbacks === 1, details);
  assert.equal(reconnected.servers.length, 1 + fallbacks, details);
  for (const row of reconnected.servers) {
    assert.equal(family(row.server_id), family(original.server_id), details);
    assert.deepEqual([row.command, row.args, row.cwd], [original.command, original.args, original.cwd], details);
    assert.notEqual(row.owner_generation, original.owner_generation, details);
    if (row !== sessionOwner) {
      assert.equal(row.materialization_state, "CACHE_ONLY", details);
      assert.equal(row.upstream_live, false, details);
    }
  }
  for (const status of [before, after, reconnected]) {
    assert.equal(status.pid, initial.pid, details);
    assert.equal(status.daemon_generation, initial.daemon_generation, details);
    assert.equal(status.owner_count, status.servers.length, details);
  }
  const beforePairs = ownerPairs(before.servers);
  const afterPairs = ownerPairs(after.servers);
  assert.ok(beforePairs.includes(replacement), `Deploy replacement missing: ${details}`);
  assert.ok(beforePairs.every(pair => afterPairs.includes(pair)), `Owner pair lost during refusal: ${details}`);
  // The original shim can reconnect during these reads, before any new tool call.
  const sessionPair = ownerPair(sessionOwner.server_id, sessionOwner.owner_generation);
  const expected = beforePairs.includes(sessionPair) ? beforePairs : [...beforePairs, sessionPair].toSorted();
  assert.deepEqual(ownerPairs(reconnected.servers), expected, `Unexpected owner census after reconnect: ${details}`);
  assert.deepEqual(afterPairs, expected.filter(pair => afterPairs.includes(pair)), `Unexpected owner pair: ${details}`);
}

void test("R3 R6 R8 real daemon: owners across CWDs retire, another namespace is untouched, readiness arrives only after demand, and the saved receipts agree", options, async (context) => {
  const scene = await restartScene(context);
  if (scene === undefined) return;
  try {
    const clients = [await scene.open(scene.fixture.home), await scene.open(join(scene.fixture.home, "second project"))];
    await scene.registerDaemon(scene.definition);
    const other = await deriveCorpusLaunch({ ...scene.fixture.inputs, environment: { HOME: scene.fixture.home, XDG_CONFIG_HOME: join(scene.fixture.home, "separate install") }, disableDense: "1" });
    await mkdir(other.namespace, { mode: 0o700 });
    await scene.open(scene.fixture.home, other); await scene.registerDaemon(other);
    const before = await scene.status(); const otherBefore = await scene.status(other);
    assert.equal(before.servers.length, 2);
    const progress: string[] = [];
    const timings: { label: string; exit: string | undefined }[] = [];
    let now = 0;
    const timers = new Set<() => void>();
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const firstRunning = scene.restart([], BUNDLE, {
      progressClock: { now: () => now, schedule: (callback: () => void) => { timers.add(callback); return () => { timers.delete(callback); }; } },
      probeNodeVersion: async (...args: Parameters<typeof scene.muxContext.probeNodeVersion>) => {
        reached.resolve(); await resume.promise; return scene.muxContext.probeNodeVersion(...args);
      },
      progress: { isTerminal: true, write: (text: string) => { progress.push(text); } },
      phases: { mark: (label: string, exit?: string) => { timings.push({ label, exit }); }, end: () => undefined } });
    try {
      await reached.promise;
      assert.equal(timers.size, 1);
      now = 2_000;
      for (const callback of [...timers]) { timers.delete(callback); callback(); }
      assert.ok(progress.at(-1)!.includes("Checking corpus launch (2s)"));
    } finally { resume.resolve(); await firstRunning; }
    const first = await firstRunning;
    assert.equal(timers.size, 0);
    for (const label of ["Acquiring corpus publication lock", "Reading installed corpus", "Checking corpus launch", "Opening corpus control", "Reading corpus publication", "Restarting corpus", "Saving corpus restart receipt", "Closing corpus control"]) {
      assert.ok(progress.some(text => text.includes(`${label} (0s)`)), label);
    }
    assert.ok(timings.some(row => row.label === "after Restarting corpus" && row.exit === "failed"));
    assert.equal(first.exit, 3, first.warnings.join("\n")); assert.equal(first.receipt?.exitCode, 3);
    assert.equal(first.lines.length, 1); assert.deepEqual(JSON.parse(first.lines[0]!), first.receipt);
    assert.equal(first.bytes, `${first.lines[0]}\n`);
    const receipt = first.receipt as unknown as { selected: { id: string; oldGeneration: string; replacement: { generation: string; state: string } }[]; retired: string[]; awaitingDemand: string[]; canary: { passed: boolean; cleanup: string } };
    assert.deepEqual(receipt.retired.toSorted(), before.servers.map(row => row.server_id).toSorted());
    assert.deepEqual(receipt.awaitingDemand.toSorted(), receipt.retired.toSorted());
    for (const entry of receipt.selected) {
      assert.equal(entry.oldGeneration, before.servers.find(row => row.server_id === entry.id)!.owner_generation);
      assert.notEqual(entry.replacement.generation, entry.oldGeneration); assert.equal(entry.replacement.state, "CACHE_ONLY");
    }
    assert.equal(receipt.canary.passed, true); assert.equal(receipt.canary.cleanup, "absent");
    const otherAfter = await scene.status(other);
    assert.deepEqual(otherAfter.servers.map(row => [row.server_id, row.owner_generation]), otherBefore.servers.map(row => [row.server_id, row.owner_generation]));
    { const rows = (await scene.status()).servers; assert.deepEqual([...new Set(rows.map(row => family(row.server_id)))].toSorted(), before.servers.map(row => row.server_id).toSorted(), JSON.stringify(rows)); }
    assert.equal(validateCorpusRestartReceipt(first.exit, first.bytes).ok, false);
    assert.equal(validateCorpusRestartReceipt(0, first.bytes).ok, false);
    for (const client of clients) assert.equal((await client.environment()).pid > 0, true);
    await scene.until(async () => served((await scene.status()).servers, before.servers.map(row => row.server_id)));
    progress.length = 0;
    const reconciled = await scene.restart(["--reconcile"], BUNDLE, { progress: { isTerminal: false, write: (text: string) => { progress.push(text); } } });
    for (const label of ["Reading corpus restart receipt", "Reconciling corpus restart"]) assert.ok(progress.includes(`cairn: ${label}: done\n`), label);
    assert.equal(reconciled.exit, 0, JSON.stringify({ exit: reconciled.exit, warnings: reconciled.warnings, lines: reconciled.lines, bytes: reconciled.bytes })); assert.equal(reconciled.receipt?.message, "Corpus server restarted. New sessions use the new build.");
    assert.equal(validateCorpusRestartReceipt(reconciled.exit, reconciled.bytes).ok, true);
    const forged = JSON.stringify({ ...reconciled.receipt, ready: [], message: "Corpus server restarted. New sessions use the new build." });
    assert.equal(validateCorpusRestartReceipt(0, forged).ok, false);
  } catch (error) { scene.fail(error); } finally { await scene.teardown(); }
});

// Holds only the canary's own bounds (between the read bound and the canary budget) until the test opens them; every other wait runs on real time.

void test("R3 no daemon running is exit 1 and the command starts none (red: opening the control starts a daemon)", options, async (context) => {
  const scene = await restartScene(context);
  if (scene === undefined) return;
  try {
    const refused = await scene.restart();
    assert.equal(refused.exit, 1, `${refused.bytes} ${refused.warnings.join()}`);
    await assert.rejects(lstat(join(scene.definition.namespace, "mcp-mux-muxd.ctl.sock")), { code: "ENOENT" });
    await rm(join(scene.fixture.home, "receipt.json"), { force: true });
    const missing = await scene.restart(["--reconcile"]);
    assert.equal(missing.exit, 1); assert.ok(missing.warnings.some(line => line.includes("Prior corpus receipt is unreadable")), missing.warnings.join());
    await writeFile(join(scene.fixture.home, "receipt.json"), "not a receipt");
    const unreadable = await scene.restart(["--reconcile"]);
    assert.equal(unreadable.exit, 1); assert.ok(unreadable.warnings.some(line => line.includes("Prior corpus receipt is unreadable")), unreadable.warnings.join());
    await assert.rejects(lstat(join(scene.definition.namespace, "mcp-mux-muxd.ctl.sock")), { code: "ENOENT" });
  } catch (error) { scene.fail(error); } finally { await scene.teardown(); }
});

void test("R3 R7 a wrong expected bundle restarts nothing, and restart after stop acknowledgement starts nothing", options, async (context) => {
  const scene = await restartScene(context);
  if (scene === undefined) return;
  try {
    const client = await scene.open(scene.fixture.home);
    const before = await scene.status();
    const wrong = await scene.restart([], "server-other-20261020T100000000Z.mjs");
    assert.equal(wrong.exit, 1); assert.equal((wrong.receipt?.notAttempted as string[]).length, 1);
    assert.deepEqual((await scene.status()).servers.map(row => row.owner_generation), before.servers.map(row => row.owner_generation));
    const changed = await deriveCorpusLaunch({ ...scene.fixture.inputs, environment: { HOME: scene.fixture.home, XDG_CONFIG_HOME: join(scene.fixture.home, "separate install") }, disableDense: "1" });
    await scene.saveRecord(changed);
    const drifted = await scene.restart();
    assert.equal(drifted.exit, 1); assert.match(drifted.warnings.join(), /namespace ownership is missing/u);
    assert.deepEqual((await scene.status()).servers.map(row => row.owner_generation), before.servers.map(row => row.owner_generation));
    await scene.saveRecord(scene.definition);
    await client.close();
    await rm(join(scene.fixture.home, "receipt.json"), { force: true });
    const stop = corpusControlInvocation(scene.definition, ["stop", "--force"]);
    await promisify(execFile)(stop.command, [...stop.args], { env: {}, cwd: scene.fixture.home, signal: context.signal, windowsHide: true });
    const stopped = await scene.restart();
    assert.equal(stopped.exit, 1, stopped.bytes);
    assert.equal((stopped.receipt?.canary as { id: string | null }).id, null);
    await waitForCorpusDaemonExit(before.pid, context.signal, scene.definition.namespace);
    await assert.rejects(lstat(join(scene.definition.namespace, "mcp-mux-muxd.ctl.sock")), { code: "ENOENT" });
    assert.equal((await scene.control(scene.definition, ["status"])).trim(), "No active mcp-mux instances found.");
  } catch (error) { scene.fail(error); } finally { await scene.teardown(); }
});

void test("R4 runbook: a locked whole-directory swap, the retained runner on the same lock, then the original session serves the new build", options, async (context) => {
  const scene = await restartScene(context);
  if (scene === undefined) return;
  const stage = join(scene.fixture.home, "stage slot"); const aside = join(scene.fixture.home, "aside slot");
  const receiptPath = join(scene.fixture.home, "deploy-receipt.json");
  const stalePath = join(scene.fixture.home, "stale.json");
  try {
    const client = await scene.open(scene.fixture.home);
    await scene.registerDaemon(scene.definition);
    const stamp = async (): Promise<string> => {
      const reply = await client.request("tools/call", { name: "index_status", arguments: {} });
      return reply.result!.content![0]!.text;
    };
    assert.equal(await stamp(), "build: abc1234 @ 2026-10-20T10:00:00.000Z");
    await buildRelease(stage, NEXT_BUNDLE, NEXT_STAMP);
    const before = await scene.status();
    const lines: string[] = [];
    let released: RunLock | undefined;
    const deploy = await withCorpusPublicationLock(scene.muxContext, async publicationLock => {
      released = publicationLock;
      await rename(scene.fixture.releaseSlot, aside);
      const gap = await scene.restart([], NEXT_BUNDLE);
      await assert.rejects(withCorpusPublicationLock(scene.muxContext, () => Promise.resolve()), (error: unknown) => error instanceof MuxPreparationError && error.code === "install-running");
      await rename(stage, scene.fixture.releaseSlot);
      const hooks = { ...scene.muxContext, print: (line: string) => { lines.push(line); }, warn: () => undefined, publicationLock };
      const staleBundle = await runMcpCommand(["restart-corpus", "--repository", scene.fixture.releaseSlot, "--expected-bundle", BUNDLE, "--json"], { ...hooks, receiptPath: stalePath });
      const unchanged = await scene.status();
      const exit = await runMcpCommand(["restart-corpus", "--repository", scene.fixture.releaseSlot, "--expected-bundle", NEXT_BUNDLE, "--json"], { ...hooks, receiptPath });
      return { gap, staleBundle, unchanged, exit };
    });
    assert.equal(deploy.gap.exit, 4); assert.equal(deploy.staleBundle, 1);
    assert.deepEqual(ownerPairs(deploy.unchanged.servers), ownerPairs(before.servers), JSON.stringify({ before, after: deploy.unchanged }));
    assert.equal(deploy.exit, 3, await readFile(receiptPath, "utf8").catch(() => lines.join()));
    const saved = readCorpusRestartReceipt(await readFile(receiptPath, "utf8"));
    assert.equal(saved.ok, true);
    assert.equal(saved.value.publication?.bundleName, NEXT_BUNDLE); assert.equal(saved.value.publication?.lockHeld, true); assert.equal(saved.value.canary.passed, true);
    const staleReceipt = await readFile(stalePath, "utf8");
    const beforeRefusal = await scene.status();
    const stale = await runMcpCommand(["restart-corpus", "--repository", scene.fixture.releaseSlot, "--expected-bundle", NEXT_BUNDLE, "--json"],
      { ...scene.muxContext, print: () => undefined, warn: () => undefined, publicationLock: released!, receiptPath: stalePath });
    assert.equal(stale, 4);
    const afterRefusal = await scene.status();
    assert.equal(await readFile(stalePath, "utf8"), staleReceipt);
    let served = "";
    await scene.until(async () => { try { served = await stamp(); return true; } catch { return false; } });
    assert.equal(served, NEXT_STAMP);
    let reconnected = afterRefusal;
    await scene.until(async () => {
      reconnected = await scene.status();
      return reconnected.servers.some(row => row.materialization_state === "READY" && row.upstream_live);
    });
    assertReleasedLockPreservedOwners(before, beforeRefusal, afterRefusal, reconnected, saved.value);
    await copyFile(receiptPath, join(scene.fixture.home, "receipt.json"));
    const settled = await scene.restart(["--reconcile"], NEXT_BUNDLE);
    assert.equal(settled.exit, 0, settled.bytes); assert.equal(validateCorpusRestartReceipt(settled.exit, settled.bytes).ok, true);
    await context.test("R4 refusal owner check accepts either receipt owner and rejects unexpected pairs", async () => {
      const otherCwd = join(scene.fixture.home, "other project");
      await scene.open(scene.fixture.home);
      await scene.open(otherCwd);
      const observed = await scene.status();
      const original = before.servers[0]!;
      const preserved = ownerPairs(reconnected.servers);
      const extra = observed.servers.filter(row => !preserved.includes(ownerPair(row.server_id, row.owner_generation)));
      const sibling = extra.find(row => family(row.server_id) === family(original.server_id));
      const unrelated = extra.find(row => row.cwd === otherCwd);
      assert.ok(sibling && unrelated, JSON.stringify(observed));
      assert.ok(reconnected.servers.some(row => row.server_id === original.server_id), JSON.stringify(reconnected));
      const [entry] = saved.value.selected;
      assert.ok(entry?.replacement, JSON.stringify(saved.value));
      for (const row of reconnected.servers) {
        const replacement = { ...entry.replacement, id: row.server_id, generation: row.owner_generation };
        const receipt = { ...saved.value, selected: [{ ...entry, replacement }] };
        assertReleasedLockPreservedOwners(before, reconnected, reconnected, reconnected, receipt);
      }
      const replaced = reconnected.servers.map(row => row.server_id === original.server_id ? original : row);
      for (const [servers, error] of [
        [[...reconnected.servers, sibling], /Unexpected owner pair/u],
        [[...reconnected.servers, unrelated], /Unexpected owner pair/u],
        [replaced, /Owner pair lost during refusal/u],
      ] as const) {
        const after = { ...afterRefusal, servers: [...servers], owner_count: servers.length };
        assert.throws(() => assertReleasedLockPreservedOwners(before, reconnected, after, reconnected, saved.value), error);
      }
    });
  } catch (error) { scene.fail(error); } finally { await scene.teardown(); }
});
