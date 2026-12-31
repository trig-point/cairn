import { lstat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { LOCAL_SIGN_IN_FILE_NAME, PERSON_CHECK_RECOVERY_FILE_NAME } from "@cairn/contract";
import { configSchema, HOST_CUTOVER_SUFFIX, type CairnConfig } from "@cairn/contract/config";
import { readConfigFileSnapshot, writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { hostInstallMode } from "@cairn/contract/install-config";
import { enabledTaskDefinitions, serviceName, type ServiceManager, type ServiceTarget } from "@cairn/host-service";
import type { ConfigPlan, HostPaths } from "./host-install-config.ts";
import { digest, readInstallRecord, savedServiceOwnsDefinitions, writeInstallRecord, type InstallRecord } from "./host-install-record.ts";
export const hostCutoverPath = (paths: HostPaths): string => paths.configPath + HOST_CUTOVER_SUFFIX;
export class HostCutoverError extends Error {}
export const isCutoverService = (name: string): boolean => /\.(sidecar|connector|relay)$/u.test(name);
export const hostCutoverPending = (paths: HostPaths): Promise<boolean> => lstat(hostCutoverPath(paths)).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return false;
  throw error;
});
export async function prepareHostConfigBackup(paths: HostPaths, operations: ConfigWriteOperations | undefined, plan: ConfigPlan, text: string,
  priorTunnel: string | undefined, record: InstallRecord, backupPath: string): Promise<string | undefined> {
  if (!plan.localToWeb) return backupPath;
  await writeConfigFileAtomically(hostCutoverPath(paths), JSON.stringify({
    config: plan.priorConfigText, nextConfig: digest(text), tunnel: priorTunnel ?? null,
    nextTunnel: plan.tunnelText === undefined ? null : digest(plan.tunnelText), tunnelDigest: record.tunnelDigest,
  }), { replaceExisting: false, flushFolder: true }, operations);
  return undefined;
}
async function checkFile(path: string, prior: string | null, next: string, operations: ConfigWriteOperations | undefined) {
  const snapshot = await readConfigFileSnapshot(path, undefined, operations);
  const current = snapshot.text ?? null;
  if (current === prior) return () => Promise.resolve();
  if (current === null || digest(current) !== next || snapshot.links !== 1) throw new HostCutoverError(`Cannot roll back a changed file at ${path}.`);
  if (prior !== null) return () => writeConfigFileAtomically(path, prior, { replaceExisting: true, baseline: snapshot.baseline, flushFolder: true }, operations);
  await checkPrivateFile(path, snapshot, operations);
  return () => unlink(path);
}
async function checkPrivateFile(path: string, { baseline, links }: Awaited<ReturnType<typeof readConfigFileSnapshot>>, operations: ConfigWriteOperations | undefined): Promise<void> {
  const privateFile = operations?.inspectPublishedFile !== undefined && baseline !== null
    ? (await operations.inspectPublishedFile(path, baseline)).strict
    : await lstat(path).then(metadata => metadata.isFile() && metadata.uid === process.getuid?.() && (metadata.mode & 0o777) === 0o600);
  if (!privateFile || links !== 1) throw new HostCutoverError(`Cannot verify the private file at ${path}.`);
}
export async function rollbackHostCutover(paths: HostPaths, operations: ConfigWriteOperations | undefined, manager: ServiceManager, target: ServiceTarget,
  restartPlane: (config: CairnConfig, configText: string, record: InstallRecord) => Promise<void>): Promise<void> {
  const path = hostCutoverPath(paths);
  const snapshot = await readConfigFileSnapshot(path, undefined, operations);
  if (snapshot.baseline === null) return;
  await checkPrivateFile(path, snapshot, operations);
  const saved = JSON.parse(snapshot.text ?? "null") as Record<string, unknown> | null;
  if (typeof saved?.config !== "string" || typeof saved.nextConfig !== "string" ||
    (saved.tunnel !== null && typeof saved.tunnel !== "string") || (saved.nextTunnel !== null && typeof saved.nextTunnel !== "string") ||
    (saved.tunnelDigest !== null && typeof saved.tunnelDigest !== "string")) throw new HostCutoverError("Invalid local host cutover checkpoint.");
  const local = configSchema.parse(JSON.parse(saved.config));
  if (hostInstallMode(local) !== "local") throw new HostCutoverError("The cutover checkpoint must hold a local config.");
  const restoreConfig = await checkFile(paths.configPath, saved.config, saved.nextConfig, operations);
  const restoreTunnel = saved.nextTunnel === null ? undefined : await checkFile(paths.tunnelConfigPath, saved.tunnel, saved.nextTunnel, operations);
  const problems: string[] = [];
  const record = await readInstallRecord(paths.recordPath, problems);
  if (problems.length > 0) throw new HostCutoverError(problems.join("; "));
  const name = serviceName(target);
  if (restoreTunnel !== undefined) {
    const current = await manager.inspect(target);
    if (current.status !== "absent" && (current.status !== "present" ||
      !savedServiceOwnsDefinitions(record.services[name], target.kind === "windows-task" ? enabledTaskDefinitions(current.definitions) : current.definitions) ||
      (await manager.remove(target, current.definitions)).outcome !== "removed")) throw new HostCutoverError(`Cannot roll back service ${name}.`);
    await restoreTunnel();
  }
  delete record.services[name];
  record.pendingRestarts = record.pendingRestarts.filter(pending => pending !== name);
  for (const [label, service] of Object.entries(record.services)) {
    if (!isCutoverService(label)) continue;
    service.appliedDigest = null;
    if (!record.pendingRestarts.includes(label)) record.pendingRestarts.push(label);
  }
  record.tunnelDigest = saved.tunnelDigest;
  await writeInstallRecord(paths.recordPath, record, operations);
  await restoreConfig();
  await restartPlane(local, saved.config, record);
  await unlink(path);
}
export const restoreCutoverConfig = async (path: string, prior: string, published: string, operations: ConfigWriteOperations | undefined): Promise<void> =>
  (await checkFile(path, prior, digest(published), operations))();
export async function retireLocalHostSignIns(config: CairnConfig, paths: HostPaths, warn: (line: string) => void, operations?: ConfigWriteOperations): Promise<void> {
  if (hostInstallMode(config) !== "web-address" || config.sidecar.access?.operatorEmail === undefined) return;
  for (const name of [LOCAL_SIGN_IN_FILE_NAME, PERSON_CHECK_RECOVERY_FILE_NAME]) {
    try {
      const path = join(paths.cairnState, name), snapshot = await readConfigFileSnapshot(path, () => undefined, operations);
      if (snapshot.baseline === null) continue;
      await checkPrivateFile(path, snapshot, operations);
      await unlink(path);
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") warn(`Could not remove ${name} (${error instanceof Error ? error.name : "unknown error"}). Rerun host install to retry.`);
    }
  }
}
