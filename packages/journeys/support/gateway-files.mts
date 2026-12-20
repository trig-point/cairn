import assert from "node:assert/strict";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { digest, fields, json, readJson, readOptional, verifiedTunnel, type Config, type InstallRecord } from "../../../test-support/gateway-install-fields.mts";
import { protectPrivateDirectory, type ReplicaPlatform } from "./gateway-services.mts";

export const cairnService = (name: string): string => `cairn.${name}`;
export const relayService = cairnService("relay");
export const memberConnector = cairnService("connector");
const resetMarkerName = "gateway-reset-required.json";
export type InstallFiles = { config: string; state: string; privateScratch: string; platform: ReplicaPlatform };
type ArtifactIdentity = { dev: bigint; ino: bigint; birth: bigint; directory: boolean; fingerprint?: string };
type ArtifactOwner = { artifacts: Map<string, ArtifactIdentity> };
type Snapshot = { path: string; text: string | undefined; sha256: string | undefined };

export async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return false; }
}

export const fleetMode = (text: string | undefined): string | undefined =>
  text === undefined ? undefined : (JSON.parse(text) as { mode: string }).mode;

export function forgetRelayService(record: InstallRecord): void {
  delete record.services[relayService];
  record.pendingRestarts = record.pendingRestarts.filter((name) => name !== relayService);
}

export async function baseline(files: InstallFiles, nodeId: string, host: boolean) {
  const resetMarker = join(files.state, resetMarkerName);
  await requireNoGatewayReset(resetMarker);
  const recordPath = join(files.state, "install-record.json");
  const [configText, recordText] = await Promise.all([readOptional(files.config), readOptional(recordPath)]);
  assert.ok(configText !== undefined && recordText !== undefined, "Installed Cairn files missing");
  const config = JSON.parse(configText) as Config, record = JSON.parse(recordText) as InstallRecord;
  const fleetPath = join(config.connector.paths.stateRoot, "fleet-mode.json");
  const mode = await readOptional(fleetPath);
  const net = join(files.state, "model-gateway");
  const keyPath = join(net, "client-key");
  const caPath = join(net, "fleet-claude-ca.pem");
  const teamCa = join(files.state, fields.teamClaudeCa);
  const routes = join(config.connector.paths.stateRoot, "gateway-routes");
  const keyRecords = join(config.connector.paths.stateRoot, "gateway-keys", "keys.json");
  const relayLog = join(files.state, "logs", ["relay", "log"].join("."));
  const ownedAbsent = [keyPath, caPath, teamCa];
  assert.ok(config.daemon.nodeId === nodeId && config.modelRelay === undefined && config.tunnel.relayHostname === undefined &&
    config.connector.modelGateway === undefined && record.modelGateway === undefined && record.services[relayService] === undefined &&
    !record.pendingRestarts.includes(relayService) && [undefined, "own-logins"].includes(record.fleetModelGateway) &&
    (mode === undefined || fleetMode(mode) === "own-logins"), "Expected an installed own-logins baseline");
  for (const path of ownedAbsent) assert.ok(!await exists(path), "Gateway file already exists in the baseline");
  if (await exists(routes)) assert.ok((await lstat(routes)).isDirectory() && (await readdir(routes)).length === 0, "Gateway settings already exist");
  const tunnelPath = join(dirname(files.config), "cloudflared.yml");
  const snapshot = (path: string, text: string | undefined): Snapshot => ({ path, text, sha256: text === undefined ? undefined : digest(text) });
  const snapshots = [snapshot(files.config, configText), snapshot(recordPath, recordText), snapshot(fleetPath, mode)];
  if (host) snapshots.push(snapshot(tunnelPath, verifiedTunnel(await readOptional(tunnelPath), record.tunnelDigest)));
  return { platform: files.platform, config, record, recordPath, fleetPath, tunnelPath, keyPath, caPath, teamCa, net, routes, relayLog, snapshots, resetMarker,
    netExisted: await exists(net), artifacts: new Map<string, ArtifactIdentity>(), expectedCa: undefined as string | undefined,
    keyRecords, priorKeys: host ? await hostKeyFingerprints(keyRecords, nodeId) : [] };
}
export type Baseline = Awaited<ReturnType<typeof baseline>>;

export async function requireNoGatewayReset(path: string): Promise<void> {
  assert.ok(!await exists(path), `Replica needs reset: ${path}`);
}

export async function restoreOrReset(path: string, backup: string, restore: () => Promise<void>): Promise<void> {
  try { await restore(); }
  catch (cause) {
    try { await writeFile(path, json({ backup }), { mode: 0o600, flag: "wx", flush: true }); }
    catch (error) { throw new AggregateError([cause, error], `Gateway recovery failed and could not write ${path}`); }
    throw new Error(`Gateway recovery failed; replica needs reset: ${path}`, { cause });
  }
}

async function hostKeyFingerprints(path: string, nodeId: string): Promise<string[]> {
  if (!await exists(path)) return [];
  const ledger = await readJson<{ version: number; keys: { nodeId: string; fingerprint: string; key?: string }[] }>(path);
  assert.ok(ledger.version === 1 && Array.isArray(ledger.keys), "Gateway key record is unreadable");
  return ledger.keys.filter((item) => item.nodeId === nodeId && typeof item.key === "string").map((item) => item.fingerprint);
}

export async function observeHostGatewayKey(before: Pick<Baseline, "artifacts" | "keyPath" | "keyRecords" | "priorKeys">, nodeId: string): Promise<void> {
  if (!await exists(before.keyPath)) return;
  const issued = (await hostKeyFingerprints(before.keyRecords, nodeId)).filter((fingerprint) => !before.priorKeys.includes(fingerprint));
  assert.ok(await observeGatewayArtifact(before, before.keyPath, issued), "Host key does not match a key issued for this attempt");
}

export async function saveBackups(files: InstallFiles, before: Baseline, signal: AbortSignal): Promise<string> {
  const directory = await mkdtemp(join(files.privateScratch, "gateway-")), path = join(directory, "backup.json");
  try {
    if (files.platform === "win32") await protectPrivateDirectory(directory, signal);
    await writeFile(path, json(before.snapshots), { mode: 0o600, flag: "wx" });
    return directory;
  } catch (error) {
    try { await rm(path, { force: true }); await rmdir(directory); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "Could not save gateway backups"); }
    throw error;
  }
}

function artifactIdentity(stats: BigIntStats): ArtifactIdentity {
  assert.ok(stats.ino !== 0n && (stats.isFile() || stats.isDirectory()), "Gateway artifact identity unavailable");
  return { dev: stats.dev, ino: stats.ino, birth: stats.birthtimeNs, directory: stats.isDirectory() };
}

export async function writeGatewayArtifact(owner: ArtifactOwner, path: string, text: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const file = await open(path, "wx", 0o600);
  try {
    owner.artifacts.set(path, artifactIdentity(await file.stat({ bigint: true })));
    await file.writeFile(text, { signal });
  } finally { await file.close(); }
}

export async function prepareKeyDirectory(before: Baseline, platform: ReplicaPlatform, signal: AbortSignal): Promise<void> {
  if (!await exists(before.net)) {
    await mkdir(before.net, { mode: 0o700 });
    before.artifacts.set(before.net, artifactIdentity(await lstat(before.net, { bigint: true })));
    if (platform === "win32") await protectPrivateDirectory(before.net, signal);
  } else {
    assert.ok((await lstat(before.net)).isDirectory() && (platform !== "win32" || before.artifacts.has(before.net)),
      "Existing gateway directory needs its own privacy proof");
  }
}

async function readArtifact(path: string) {
  const identity = artifactIdentity(await lstat(path, { bigint: true }));
  assert.ok(!identity.directory, "Gateway artifact must be a regular file");
  const file = await open(path, "r");
  try {
    assert.ok(isDeepStrictEqual(artifactIdentity(await file.stat({ bigint: true })), identity), "Gateway artifact changed during observation");
    return { ...identity, fingerprint: digest((await file.readFile("utf8")).trim()) };
  } finally { await file.close(); }
}

export async function observeGatewayArtifact(before: ArtifactOwner, path: string, expected: string | readonly string[]): Promise<boolean> {
  if (!await exists(path)) return false;
  const current = await readArtifact(path), saved = before.artifacts.get(path);
  assert.ok(saved === undefined || isDeepStrictEqual(saved, current), "Gateway artifact was replaced after observation");
  if (!(typeof expected === "string" ? current.fingerprint === expected : expected.includes(current.fingerprint))) return false;
  before.artifacts.set(path, current);
  return true;
}

export async function removeGatewayFiles(before: Pick<Baseline, "artifacts" | "caPath" | "keyPath" | "routes" | "resetMarker">): Promise<void> {
  await requireNoGatewayReset(before.resetMarker);
  const failures: unknown[] = [];
  for (const path of [before.caPath, before.keyPath]) {
    if (!before.artifacts.has(path) && await exists(path)) failures.push(new Error(`Gateway artifact ownership unverified: ${path}`));
  }
  for (const [path, identity] of [...before.artifacts].reverse()) {
    try {
      if (await exists(path)) {
        const current = identity.fingerprint === undefined ? artifactIdentity(await lstat(path, { bigint: true })) : await readArtifact(path);
        assert.ok(isDeepStrictEqual(current, identity), "Gateway artifact changed before cleanup");
        if (identity.directory) await rmdir(path);
        else await rm(path);
      }
      before.artifacts.delete(path);
    } catch (error) { failures.push(error); }
  }
  if (await exists(before.routes)) {
    if (!(await lstat(before.routes)).isDirectory() || (await readdir(before.routes)).length > 0) failures.push(new Error("Gateway settings remain"));
  }
  if (failures.length > 0) throw new AggregateError(failures, "Could not restore gateway files");
}
