import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST, resolveConfigFilePath, resolveRegistryReloadPaths } from "@cairn/contract/config";
import { buildInstallConfig } from "@cairn/contract/install-config";
import {
  ExactReloadConfigError,
  readExactReloadConfig,
  reportRegistryReload,
  verifyReloadConfigDigest,
} from "../src/connector-uplink/registry-reload-report.ts";
import { MachineRegistryReloader } from "../src/connector-uplink/registry-reload.ts";
import { MemoryRevocationStore, RevocableMachineRegistry } from "../src/connector-uplink/registry.ts";
import type { FleetReloadOutcome } from "../src/connector-uplink/registry-reload.ts";
import { assertOwnerOnly, privateTempDirectory } from "./private-file-fixtures.mts";

type World = Readonly<{
  root: string;
  environment: NodeJS.ProcessEnv;
  attemptId: string;
  configDigest: string;
  releaseDigest: string;
  configPath: string;
  paths: ReturnType<typeof resolveRegistryReloadPaths>;
}>;

const applied: FleetReloadOutcome = { kind: "applied", generation: 1, added: [], removed: [], rotated: [] };

void test("a captured disk reload queued behind a publication rejects its stale digest", async () => {
  await withWorld(async (world) => {
    const registry = new RevocableMachineRegistry();
    const entered = Promise.withResolvers<void>();
    const published = Promise.withResolvers<void>();
    const reloader = new MachineRegistryReloader({ registry, store: new MemoryRevocationStore(),
      readCredential: () => Promise.reject(new Error("unexpected credential read")),
      effects: { addMachine() {}, removeMachine() {}, closeRevokedLegs() {} }, onDiagnostic() {},
    });
    const mutation = reloader.reloadFrom(async () => { entered.resolve(); await published.promise; return []; });
    await entered.promise;
    const stale = reloader.reloadFrom(async () => { await verifyReloadConfigDigest(world.environment, world.configDigest); throw new Error("stale rows reached"); });
    await writeFile(world.configPath, `${await readFile(world.configPath, "utf8")} `);
    published.resolve();
    assert.equal((await mutation).kind, "applied");
    const result = await stale;
    assert.equal(result.kind, "refused");
    if (result.kind === "refused") assert.match(result.reason, /Reload config changed/u);
    assert.equal(registry.snapshot.generation, 1);
  });
});

async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const root = await privateTempDirectory(join(await realpath(tmpdir()), "cai2056-report-"));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const attemptId = randomUUID();
  const paths = resolveRegistryReloadPaths(environment, attemptId);
  const configPath = resolveConfigFilePath(environment);
  try {
    await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
    await mkdir(paths.directory, { recursive: true, mode: 0o700 });
    const config = buildInstallConfig({ role: "host", nodeId: "host-fixture", browserOrigin: `https://${BACKUP_GITHUB_SSH_HOST}`, tunnelName: "fixture", environment });
    const configText = `${JSON.stringify(config)}\n`;
    await writeFile(configPath, configText, { mode: 0o600 });
    const configDigest = createHash("sha256").update(configText).digest("hex");
    const releaseDigest = createHash("sha256").update(randomUUID()).digest("hex");
    await run({ root, environment, attemptId, configDigest, releaseDigest, configPath, paths });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeRequest(world: World, changes: Record<string, unknown> = {}): Promise<void> {
  await writeFile(world.paths.requestPath, JSON.stringify({
    version: 1, attemptId: world.attemptId, configDigest: world.configDigest, pid: process.pid, releaseDigest: world.releaseDigest, ...changes,
  }), { mode: 0o600 });
}

async function resultExists(world: World): Promise<boolean> {
  return (await readdir(world.paths.directory)).includes("result.json");
}

void test("an unsafe config mode and a symlinked config are refused without repair", {
  skip: process.platform === "win32" ? "Windows has no POSIX file modes and file symlinks need a privilege" : false,
}, async () => {
  await withWorld(async (world) => {
    await chmod(world.configPath, 0o644);
    await assert.rejects(readExactReloadConfig(world.environment), ExactReloadConfigError);
    assert.equal((await lstat(world.configPath)).mode & 0o777, 0o644);
    await chmod(world.configPath, 0o600);
    const original = await readFile(world.configPath, "utf8");
    const other = join(world.root, "other.json");
    await writeFile(other, original, { mode: 0o600 });
    await rm(world.configPath);
    await symlink(other, world.configPath);
    await assert.rejects(readExactReloadConfig(world.environment), ExactReloadConfigError);
    assert.equal((await readFile(other, "utf8")) === original, true);
  });
});

void test("ordinary absent requests are ignored without creating a result", async () => {
  await withWorld(async (world) => {
    assert.deepEqual(await reportRegistryReload(world.environment, world.configDigest, world.releaseDigest, applied), { kind: "ignored", cause: "absent-request" });
    assert.equal(await resultExists(world), false);
    await rm(world.paths.root, { recursive: true });
    assert.deepEqual(await reportRegistryReload(world.environment, undefined, undefined, applied), { kind: "ignored", cause: "absent-request" });
    assert.equal((await readdir(dirname(world.paths.root))).includes("install-admission"), false);
  });
});

void test("each reload outcome produces only correlated structural fields in an owner-only result", async () => {
  const outcomes: FleetReloadOutcome[] = [
    applied,
    { kind: "applied-with-failed-effects", generation: 2, added: [], removed: [], rotated: [], failures: ["fixture-effect"] },
    ...["validation", "commit", "indeterminate", "unavailable"].map((cause) => ({ kind: "refused" as const, reason: "fixture-reason", cause: cause as "validation" | "commit" | "indeterminate" | "unavailable" })),
  ];
  for (const [index, outcome] of outcomes.entries()) {
    await withWorld(async (world) => {
      await writeRequest(world);
      assert.deepEqual(await reportRegistryReload(world.environment, world.configDigest, world.releaseDigest, outcome), { kind: "reported" });
      const result = JSON.parse(await readFile(world.paths.resultPath, "utf8")) as Record<string, unknown>;
      assert.deepEqual(Object.keys(result).sort(), ["attemptId", "configDigest", "outcome", "pid", "releaseDigest", "version"]);
      assert.equal(result.version, 1);
      assert.equal(result.attemptId, world.attemptId);
      assert.equal(result.pid, process.pid);
      assert.equal(result.configDigest === world.configDigest, true);
      assert.equal(result.releaseDigest === world.releaseDigest, true);
      assert.equal(result.outcome, ["applied", "failed-effects", "validation", "commit", "indeterminate", "unavailable"][index]);
      await assertOwnerOnly(world.paths.resultPath);
      await assertOwnerOnly(world.paths.directory, "directory");
      assert.deepEqual(await readdir(world.paths.directory), ["result.json"]);
    });
  }
});
