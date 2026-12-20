import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { buildHostInstallConfig } from "@cairn/contract/install-config";
import { ConfigPublicationError, nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { protectInstallLock, removeMachineConfigRow, tryTakeRunLock } from "../src/index.ts";

void test("a caller-held install lock removes only the selected row and retains parsed config", async () => {
  const root = await mkdtemp(join(tmpdir(), "revoke-config-"));
  const configPath = join(root, "config.json");
  const lockPath = join(root, "install-lock.db");
  const raw = buildHostInstallConfig({ nodeId: "host", browserOrigin: `https://${BACKUP_GITHUB_SSH_HOST}`, uplinkHostname: BACKUP_GITHUB_SSH_HOST, tunnelName: "scratch", reviewResearchHostNodeId: "research", environment: { HOME: root }, repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: "fixture-connector" });
  raw.sidecar.authToken = randomBytes(32).toString("base64url");
  raw.sidecar.fleet!.machines = ["host", "member", "other"].map((nodeId) => ({ nodeId, credentialPath: join(root, `${nodeId}.json`) }));
  const text = JSON.stringify(raw);
  await writeFile(configPath, text, { mode: 0o600 });
  const held = await tryTakeRunLock(lockPath);
  assert.equal(held.kind, "held");
  if (held.kind !== "held") throw new Error("install lock unavailable");
  try {
    await protectInstallLock(lockPath);
    const backup = await tryTakeRunLock(join(root, "backup", "run-lock.db"));
    assert.equal(backup.kind, "held");
    if (backup.kind !== "held") throw new Error("backup lock unavailable");
    try {
      await assert.rejects(removeMachineConfigRow({ nodeId: "member", configPath, text, lockPath, lock: backup.lock, readText: (path) => readFile(path, "utf8"), beforeWrite: () => { throw new Error("unexpected publication"); } }), { message: "Install lock is not held" });
      assert.equal(await readFile(configPath, "utf8"), text);
    } finally { backup.lock.release(); }
    if (process.platform !== "win32") assert.equal((await stat(lockPath)).mode & 0o777, 0o600);
    let attempted = false;
    await removeMachineConfigRow({ nodeId: "member", configPath, text, lockPath, lock: held.lock, readText: (path) => readFile(path, "utf8"), beforeWrite: () => { attempted = true; } });
    assert.equal(attempted, true);
    assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), { ...raw, sidecar: { ...raw.sidecar, fleet: { ...raw.sidecar.fleet, machines: [raw.sidecar.fleet!.machines[0], raw.sidecar.fleet!.machines[2]] } } });
    if (process.platform !== "win32") assert.equal((await stat(configPath)).mode & 0o777, 0o600);
    assert.equal((await tryTakeRunLock(lockPath)).kind, "busy");
    const committed = await readFile(configPath, "utf8");
    const files = (await readdir(root)).sort();
    await assert.rejects(removeMachineConfigRow({ nodeId: "other", configPath, text, lockPath, lock: held.lock, readText: (path) => readFile(path, "utf8"), beforeWrite: () => { throw new Error("unexpected publication"); } }), { message: "Host config changed; rerun revocation" });
    assert.equal((await tryTakeRunLock(lockPath)).kind, "busy");
    assert.equal(await readFile(configPath, "utf8"), committed);
    await assert.rejects(removeMachineConfigRow({ nodeId: "other", configPath, text: committed, lockPath, lock: held.lock, readText: (path) => readFile(path, "utf8"), beforeWrite: () => { attempted = false; }, writeOperations: { ...nodeConfigWriteOperations, commitReplacing: () => Promise.reject(new Error("write refused")) } }), { message: "Config write failed: write refused; restore config write access" });
    assert.equal((await tryTakeRunLock(lockPath)).kind, "busy");
    assert.equal(attempted, false);
    assert.equal(await readFile(configPath, "utf8"), committed);
    assert.deepEqual((await readdir(root)).sort(), files);
    for (const outcome of ["confirmed-refused", "unconfirmed"] as const) {
      const refusal = new ConfigPublicationError(outcome, `${outcome}: move at ${configPath}`);
      await assert.rejects(removeMachineConfigRow({ nodeId: "other", configPath, text: committed, lockPath, lock: held.lock, readText: (path) => readFile(path, "utf8"), beforeWrite: () => undefined,
        writeOperations: { ...nodeConfigWriteOperations, commitReplacing: () => Promise.reject(refusal) } }), { outcome, cause: refusal, message: `Config write failed: ${refusal.message}; restore config write access` });
      assert.equal(await readFile(configPath, "utf8"), committed);
    }
    held.lock.release();
    await assert.rejects(removeMachineConfigRow({ nodeId: "other", configPath, text: committed, lockPath, lock: held.lock, readText: (path) => readFile(path, "utf8"), beforeWrite: () => { throw new Error("unexpected publication"); } }), { message: "Install lock is not held" });
    assert.equal(await readFile(configPath, "utf8"), committed);
  } finally { held.lock.release(); held.lock.release(); await rm(root, { recursive: true, force: true }); }
});

void test("install lock reports its current holder and clears the holder on release", async () => {
  const root = await mkdtemp(join(tmpdir(), "install-lock-holder-"));
  const lockPath = join(root, "install-lock.db");
  const holderPath = `${lockPath}.holder.json`;
  const command = "cairn admit";
  try {
    const before = Date.now();
    const held = await tryTakeRunLock(lockPath, command);
    assert.equal(held.kind, "held");
    const after = Date.now();
    try {
      const busy = await tryTakeRunLock(lockPath, "member revoke");
      assert.equal(busy.kind, "busy");
      assert.ok(busy.holder);
      assert.equal(busy.holder.pid, process.pid);
      assert.equal(busy.holder.command, command);
      const acquired = Date.parse(busy.holder.acquiredAt);
      assert.ok(acquired >= before && acquired <= after);
      await writeFile(holderPath, "");
      assert.deepEqual(await tryTakeRunLock(lockPath, "member revoke"), { kind: "busy" });
      await writeFile(holderPath, JSON.stringify({ ...busy.holder, pid: 0 }));
      assert.deepEqual(await tryTakeRunLock(lockPath, "member revoke"), { kind: "busy" });
    } finally { held.lock.release(); }
    await assert.rejects(stat(holderPath), { code: "ENOENT" });
    await assert.rejects(stat(`${lockPath}.holder.db`), { code: "ENOENT" });
    const next = await tryTakeRunLock(lockPath);
    assert.equal(next.kind, "held");
    try { assert.deepEqual(await tryTakeRunLock(lockPath, "member revoke"), { kind: "busy" }); }
    finally { next.lock.release(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("install lock ignores a stale holder whose PID is live", async () => {
  const root = await mkdtemp(join(tmpdir(), "install-lock-stale-holder-"));
  const lockPath = join(root, "install-lock.db");
  const holderPath = `${lockPath}.holder.json`;
  const stale = JSON.stringify({ pid: process.pid, command: "cairn admit", acquiredAt: "2026-11-20T18:35:05.000Z",
    acquisitionId: "a9c4d732-d5cf-41e3-9ada-ac77ba6c3629" });
  try {
    await writeFile(holderPath, stale);
    const held = await tryTakeRunLock(lockPath);
    assert.equal(held.kind, "held");
    try {
      assert.deepEqual(await tryTakeRunLock(lockPath, "member revoke"), { kind: "busy" });
      await assert.rejects(stat(holderPath), { code: "ENOENT" });
      await writeFile(`${lockPath}.holder.db`, "");
      await writeFile(holderPath, stale);
      assert.deepEqual(await tryTakeRunLock(lockPath, "member revoke"), { kind: "busy" });
    } finally { held.lock.release(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
