import { lstat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { LOCAL_SIGN_IN_FILE_NAME, PERSON_CHECK_RECOVERY_FILE_NAME } from "@cairn/contract";
import { configSchema, type CairnConfig } from "@cairn/contract/config";
import { readConfigFileSnapshot, writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { hostInstallMode } from "@cairn/contract/install-config";
import { serviceName, type ServiceManager, type ServiceTarget } from "@cairn/host-service";
import type { ConfigPlan, HostPaths } from "./host-install-config.ts";
import { digest, readInstallRecord, savedServiceOwnsDefinitions, writeInstallRecord, type InstallRecord } from "./host-install-record.ts";

export const hostCutoverPath = (paths: HostPaths): string => `${paths.configPath}.local-cutover`;
export async function hostCutoverPending(paths: HostPaths): Promise<boolean> {
  try { await lstat(hostCutoverPath(paths)); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

export async function prepareHostConfigBackup(paths: HostPaths, operations: ConfigWriteOperations | undefined, plan: ConfigPlan, text: string,
  priorTunnel: string | undefined, record: InstallRecord, backupPath: string): Promise<string | undefined> {
  if (!plan.localToWeb) return backupPath;
  await writeConfigFileAtomically(hostCutoverPath(paths), JSON.stringify({
    config: plan.priorConfigText, nextConfig: digest(text), tunnel: priorTunnel ?? null,
    nextTunnel: plan.tunnelText === undefined ? null : digest(plan.tunnelText), tunnelDigest: record.tunnelDigest,
  }), { replaceExisting: false, flushFolder: true }, operations);
  return undefined;
}

async function removeFile(path: string, operations: ConfigWriteOperations | undefined): Promise<void> {
  if (operations === undefined) await unlink(path);
  else await operations.removeFile(path);
}

async function restoreFile(path: string, prior: string | null, next: string, operations: ConfigWriteOperations | undefined): Promise<void> {
  const snapshot = await readConfigFileSnapshot(path, undefined, operations);
  const current = snapshot.text ?? null;
  if (current === prior) return;
  if (current === null || digest(current) !== next) throw new Error(`Cannot roll back a changed file at ${path}.`);
  if (prior === null) await removeFile(path, operations);
  else await writeConfigFileAtomically(path, prior, { replaceExisting: true, baseline: snapshot.baseline, flushFolder: true }, operations);
}

export async function rollbackHostCutover(paths: HostPaths, operations: ConfigWriteOperations | undefined, manager: ServiceManager, target: ServiceTarget): Promise<void> {
  if (!await hostCutoverPending(paths)) return;
  const path = hostCutoverPath(paths);
  const { baseline, text, links } = await readConfigFileSnapshot(path, undefined, operations);
  if (baseline === null || text === undefined || links !== 1) throw new Error("Cannot read the local host cutover checkpoint.");
  if (target.kind === "windows-task") {
    if (!(await operations?.inspectPublishedFile?.(path, baseline))?.strict) throw new Error("Host cutover checkpoint is not private.");
  } else {
    const metadata = await lstat(path);
    if (metadata.uid !== process.getuid?.() || (metadata.mode & 0o777) !== 0o600) throw new Error("Host cutover checkpoint is not private.");
  }
  const saved = JSON.parse(text) as Record<string, unknown> | null;
  if (typeof saved?.config !== "string" || typeof saved.nextConfig !== "string" ||
    (saved.tunnel !== null && typeof saved.tunnel !== "string") || (saved.nextTunnel !== null && typeof saved.nextTunnel !== "string") ||
    (saved.tunnelDigest !== null && typeof saved.tunnelDigest !== "string") ||
    hostInstallMode(configSchema.parse(JSON.parse(saved.config))) !== "local") throw new Error("Invalid local host cutover checkpoint.");
  const problems: string[] = [];
  const record = await readInstallRecord(paths.recordPath, problems);
  if (problems.length > 0) throw new Error(problems.join("; "));
  const name = serviceName(target);
  if (saved.nextTunnel !== null) {
    const current = await manager.inspect(target);
    if (current.status !== "absent" && (current.status !== "present" ||
      !savedServiceOwnsDefinitions(record.services[name], current.definitions) ||
      (await manager.remove(target, current.definitions)).outcome !== "removed")) throw new Error(`Cannot roll back service ${name}.`);
    await restoreFile(paths.tunnelConfigPath, saved.tunnel, saved.nextTunnel, operations);
  }
  delete record.services[name];
  record.pendingRestarts = record.pendingRestarts.filter(pending => pending !== name);
  record.tunnelDigest = saved.tunnelDigest;
  await writeInstallRecord(paths.recordPath, record, operations);
  await restoreFile(paths.configPath, saved.config, saved.nextConfig, operations);
  await removeFile(path, operations);
}

export async function retireLocalHostSignIns(config: CairnConfig, paths: HostPaths, operations: ConfigWriteOperations | undefined,
  warn: (line: string) => void): Promise<void> {
  if (hostInstallMode(config) !== "web-address" || config.sidecar.access?.operatorEmail === undefined) return;
  for (const name of [LOCAL_SIGN_IN_FILE_NAME, PERSON_CHECK_RECOVERY_FILE_NAME]) {
    try { await removeFile(join(paths.cairnState, name), operations); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") warn(`Could not remove ${name} (${code ?? (error instanceof Error ? error.name : "unknown error")}). Rerun host install to retry.`);
    }
  }
}
