import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { recordMoveOutcome, recordOpenMove } from "@cairn/contract/host-record";
import { ROLE_MOVE_RUN, type ProgramRun } from "@cairn/contract/program-run";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { tryTakeRunLock } from "@cairn/host-service";
import { gatewayMoveDockerSteps } from "../src/gateway-move-docker-steps.ts";
import { readGatewayMoveState, saveGatewayMoveState } from "../src/gateway-move-state.ts";
import { writeInstallRecord } from "../src/host-install-record.ts";
import type { InstallRecord } from "../src/install-shared-types.ts";
import { fakeContainerId, fakeDocker, MOVED_HOST } from "./support/uninstall-fixture.mts";

const empty: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };

void test("gateway steps repair a held source and remove it on its original Docker after the host changes roles", async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gateway-docker-steps-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const paths = resolveHostInstallPaths(environment, "old");
  const config = resolveConfigFilePath(environment);
  await mkdir(dirname(config), { recursive: true, mode: 0o700 });
  await writeFile(config, JSON.stringify({ daemon: { nodeId: "old" } }), { mode: 0o600 });
  const move = { role: "gateways", machine: "new", previousMachine: "old", by: "operator", how: "terminal" } as const;
  const operations = nodeConfigWriteOperations;
  let entry = await recordOpenMove(move, environment, operations);
  const containers = new Map([["codex-lb-moving", "image"]]);
  const id = fakeContainerId("codex-lb-moving");
  const base = fakeDocker(containers, new Set(), new Set());
  let running = true;
  const adapter = { ...base, run: (args: readonly string[]) => {
    if (args[1] === "inspect" && containers.size > 0) return Promise.resolve({ exitCode: 0,
      stdout: args[3]?.includes("StartedAt") ? "0|original" : `${id}|/${[...containers.keys()][0]}|no|${running ? "running" : "exited"}|0|false|codex-lb-data` });
    if (args[1] === "rename") { containers.clear(); containers.set(args[3]!, "image"); }
    if (args[1] === "rename" || args[1] === "update" || args[1] === "start") return Promise.resolve({ exitCode: 0, stdout: "" });
    return base.run(args);
  } };
  const held = { id, name: "codex-lb", volume: "codex-lb-data", restart: "always", created: true, startedAt: "original",
    server: { kind: "codex" as const, port: 2455 } };
  const resources = [{ kind: "container", name: held.name, volume: held.volume, image: "codex-lb:1", created: true, containerId: id, ports: [2455] }] as const;
  const local = () => ({ environment, operations, move: { role: "gateways" as const, number: entry.number, recordAt: entry.at, dockerHost: MOVED_HOST } });
  const steps = () => gatewayMoveDockerSteps({ environment, entry, dockerHost: MOVED_HOST, operations, print: () => undefined,
    probe: () => Promise.resolve(true), dockerAt: (host) => { assert.equal(host, MOVED_HOST); return adapter; } });
  await writeInstallRecord(paths.recordPath, { ...empty, modelGateway: { resources, publicCaPath: join(root, "ca.pem") } });
  await saveGatewayMoveState(local(), { held: [held] });
  assert.equal(await steps().isOldRunning(), false);
  await assert.rejects(steps().removeSource(), /durably started/u);
  await recordMoveOutcome(entry, "went-back", environment, operations);
  const lock = await tryTakeRunLock(paths.lockPath);
  assert.equal(lock.kind, "held");
  try { await steps().releaseSourceUnderRestartLocks(); } finally { lock.lock.release(); }
  assert.deepEqual([...containers.keys()], ["codex-lb"]);
  assert.equal(await readGatewayMoveState(local()), undefined);

  entry = await recordOpenMove(move, environment, operations);
  running = false;
  containers.clear();
  containers.set("codex-lb-moving", "image");
  await saveGatewayMoveState(local(), { held: [held] });
  await writeInstallRecord(paths.recordPath, { ...empty, movedGateways: [{ dockerHost: MOVED_HOST, resources }] });
  await recordMoveOutcome(entry, "started", environment, operations);
  const busy = await tryTakeRunLock(paths.lockPath);
  assert.equal(busy.kind, "held");
  try { await assert.rejects(steps().removeSource(), /busy/u); } finally { busy.lock.release(); }
  assert.deepEqual(await steps().removeSource(), { left: [] });
  assert.equal(containers.size, 0);
  await recordMoveOutcome(entry, "done", environment, operations);
  await steps().clearCompleted("old");
  assert.equal(await readGatewayMoveState(local()), undefined);
});

void test("destination mutation waits for the exact durable start and a source removal receipt", async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gateway-docker-start-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const config = resolveConfigFilePath(environment);
  await mkdir(dirname(config), { mode: 0o700, recursive: true });
  await writeFile(config, JSON.stringify({ daemon: { nodeId: "new" } }), { mode: 0o600 });
  const operations = nodeConfigWriteOperations;
  const entry = await recordOpenMove({ role: "gateways", machine: "new", previousMachine: "old", by: "operator", how: "terminal" }, environment, operations);
  const steps = (writes = operations) => gatewayMoveDockerSteps({ environment, entry, dockerHost: null, operations: writes,
    print: () => undefined, dockerAt: () => fakeDocker(new Map(), new Set(), new Set()) });
  const proof = { kind: "removed", entry } as const;
  let starts = 0;
  const start = () => Promise.resolve(++starts);
  await assert.rejects(steps().startDestination(proof, start), /does not permit/u);
  await recordMoveOutcome(entry, "started", environment, operations);
  await assert.rejects(steps().startDestination({ ...proof, entry: { ...entry, number: entry.number + 1 } }, start), /neither been verified/u);
  await assert.rejects(steps({ ...operations, flushFolder: () => Promise.reject(new Error("flush failed")) }).startDestination(proof, start), /may not survive/u);
  assert.equal(starts, 0);
  assert.equal(await steps().startDestination(proof, start), 1);
  const journal: ProgramRun = { version: 1, run: ROLE_MOVE_RUN, id: `gateways-${entry.number}`, recordAt: entry.at, startedAt: entry.at,
    direction: "forward", reason: null, end: null, steps: [{ name: "started", state: "finished", at: entry.at, reason: null }] };
  await assert.rejects(steps().startDestination({ kind: "owed", entry, journal }, start), /neither been verified/u);
  assert.equal(await steps().startDestination({ kind: "owed", entry, journal: { ...journal, summary: { oldCopyKept: true } } }, start), 2);
});
