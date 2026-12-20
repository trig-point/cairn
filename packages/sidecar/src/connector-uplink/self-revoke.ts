import { dirname } from "node:path";
import { ConfigPublicationError, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import type { ConnectorRevokeSelfReplyFrame, ConnectorRevokeSelfRefusalReason, InstallLockHolder } from "@cairn/contract/fleet";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import {
  createWindowsConfigWriteOperations, protectInstallLock, removeMachineConfigRow,
  secureWindowsDirectories, tryTakeRunLock, withSharedPowerShell, type RunLock,
} from "@cairn/host-service";
import { machineSecretHash, type RevocableMachineRegistry } from "./registry.ts";
import { MachineRegistryReloader, readMachineRegistryCredential, type MachineRegistryRow, type RecordStep, type RegistryReloadStep } from "./registry-reload.ts";
import { readExactReloadConfig, readProtectedDocument } from "./registry-reload-report.ts";

export type SelfRevokeStep = RegistryReloadStep | "initialConfigRead" | "secureLockDirectory" | "takeLock"
  | "protectLock" | "lockedConfigRead" | "admissionsRead" | "credentialRead" | "preWriteConfigRead" | "configWrite"
  | "publishedConfigRead" | "resolveRows";

export type SelfRevokePowerShellReport = Readonly<{ requests: number; starts: number; longestWaitMilliseconds: number }>;

export type SelfRevokeRequest = Readonly<{
  nodeId: string;
  credentialGeneration: number;
  /** Marks the serialized reload starting this request's work, for timing diagnostics. */
  recordStart?(): void;
  recordStep?: RecordStep<SelfRevokeStep>;
  recordPowerShell?(report: SelfRevokePowerShellReport): void;
  recordCommit(secretHash: string, generation: number): void;
  reply(result: ConnectorRevokeSelfReplyFrame["result"]): void;
}>;

type SelfRevokeOptions = Readonly<{
  environment: NodeJS.ProcessEnv;
  registry: RevocableMachineRegistry;
  reloader: MachineRegistryReloader;
  rows(config: Awaited<ReturnType<typeof readExactReloadConfig>>["config"]): Promise<readonly MachineRegistryRow[]>;
  seal(): void;
  diagnostic(error: unknown): void;
  writeOperations?: ConfigWriteOperations;
}>;

class SelfRevokeRefusal extends Error {
  public readonly reason: ConnectorRevokeSelfRefusalReason;
  public readonly holder: InstallLockHolder | undefined;
  public constructor(reason: ConnectorRevokeSelfRefusalReason, holder?: InstallLockHolder, options?: ErrorOptions) {
    super(reason, options); this.reason = reason; this.holder = holder;
  }
}

function lockBusyRefusal(holder: InstallLockHolder | undefined, diagnostic: SelfRevokeOptions["diagnostic"]): SelfRevokeRefusal {
  diagnostic(holder === undefined ? "Member revoke lock-busy: holder unavailable"
    : `Member revoke lock-busy: PID ${holder.pid}, ${holder.command}, since ${holder.acquiredAt}`);
  return new SelfRevokeRefusal("lock-busy", holder);
}

export function createSelfRevokeHandler(options: SelfRevokeOptions): (request: SelfRevokeRequest) => Promise<void> {
  return async (request) => {
    const paths = resolveHostInstallPaths(options.environment, request.nodeId);
    const measure = async <TResult>(step: SelfRevokeStep, run: () => Promise<TResult>): Promise<TResult> => {
      const started = performance.now();
      try { return await run(); }
      finally { request.recordStep?.(step, performance.now() - started); }
    };
    let lock: RunLock | undefined;
    let refusal: SelfRevokeRefusal | undefined;
    let selectedHash: string | undefined;
    let absent = false;
    let unconfirmedWrite = false;
    let replied = false;
    let committed: Extract<ConnectorRevokeSelfReplyFrame["result"], { kind: "committed" }> | undefined;
    const release = (): void => { const held = lock; lock = undefined; held?.release(); };
    const answer = (result: ConnectorRevokeSelfReplyFrame["result"]): void => { replied = true; request.reply(result); };
    const currentCredential = () => options.registry.snapshot.admitted.find((entry) => entry.nodeId === request.nodeId);
    try {
      // Incoming connections can arrive outside the sidecar's startup PowerShell scope.
      await options.reloader.reloadFrom(() => withSharedPowerShell(async () => {
        request.recordStart?.();
        try {
          const initial = await measure("initialConfigRead", () => readExactReloadConfig(options.environment));
          excludeHost(initial.config, request.nodeId);
          try { if (process.platform === "win32") await measure("secureLockDirectory", () => secureWindowsDirectories([dirname(paths.lockPath)])); }
          catch { throw new SelfRevokeRefusal("lock-unavailable"); }
          const attempt = await measure("takeLock", () => tryTakeRunLock(paths.lockPath, "member self-revoke"));
          if (attempt.kind === "busy") throw lockBusyRefusal(attempt.holder, options.diagnostic);
          if (attempt.kind !== "held") throw new SelfRevokeRefusal("lock-unavailable");
          lock = attempt.lock;
          try { await measure("protectLock", () => protectInstallLock(paths.lockPath)); }
          catch { throw new SelfRevokeRefusal("lock-unavailable"); }
          const fresh = await measure("lockedConfigRead", () => readExactReloadConfig(options.environment));
          excludeHost(fresh.config, request.nodeId);
          const rows = fresh.config.sidecar.fleet?.machines;
          if (rows === undefined || rows.filter((row) => row.nodeId === request.nodeId).length > 1) throw new SelfRevokeRefusal("validation");
          const selected = currentCredential();
          if (selected?.credentialGeneration !== request.credentialGeneration) throw new SelfRevokeRefusal("validation");
          selectedHash = selected.secretHash;
          const row = rows.find((entry) => entry.nodeId === request.nodeId);
          await measure("admissionsRead", () => requireSettledAdmissions(paths.recordPath,
            row === undefined ? { nodeId: request.nodeId, secretHash: selected.secretHash } : undefined));
          if (row !== undefined) {
            const credential = await measure("credentialRead", () => readMachineRegistryCredential(row.credentialPath));
            if (credential.nodeId !== request.nodeId || machineSecretHash(credential.secret) !== selectedHash) throw new SelfRevokeRefusal("validation");
            await removeRequestedRow(request.nodeId, fresh.text, paths.configPath, paths.lockPath, lock,
              () => currentCredential()?.credentialGeneration === request.credentialGeneration, request.recordStep, options.writeOperations);
          }
          const published = await measure("publishedConfigRead", () => readExactReloadConfig(options.environment));
          if (published.config.sidecar.fleet?.machines.some((row) => row.nodeId === request.nodeId) !== false) throw new SelfRevokeRefusal("config-changed");
          absent = true;
          return await measure("resolveRows", () => options.rows(published.config));
        } catch (error) {
          refusal = error instanceof SelfRevokeRefusal ? error : new SelfRevokeRefusal("validation");
          unconfirmedWrite = error instanceof SelfRevokeRefusal && error.cause instanceof ConfigPublicationError && error.cause.outcome === "unconfirmed";
          throw error;
        }
      }, { report: (report) => request.recordPowerShell?.(report) }), (outcome) => {
        let result: ConnectorRevokeSelfReplyFrame["result"];
        if (outcome.kind === "refused") {
          if (outcome.cause === "indeterminate" || unconfirmedWrite) { options.seal(); result = { kind: "unconfirmed" }; }
          else {
            const reason = refusal?.reason ?? (outcome.cause === "commit" ? "commit" : outcome.cause === "unavailable" ? "indeterminate" : "validation");
            const holder = refusal?.holder;
            result = { kind: "refused", reason, ...(holder === undefined ? {} : { holder }) };
          }
        } else result = committed ?? { kind: "unconfirmed" };
        try { release(); }
        finally { answer(result); }
      }, (generation) => {
        const snapshot = options.registry.snapshot;
        if (absent && selectedHash !== undefined && snapshot.revokedHashes.includes(selectedHash)
          && !snapshot.admitted.some((entry) => entry.nodeId === request.nodeId || entry.secretHash === selectedHash)) {
          committed = { kind: "committed", generation };
          request.recordCommit(selectedHash, generation);
        }
      }, request.recordStep);
    } catch (error) {
      options.diagnostic(error);
      release();
      if (!replied) answer(committed ?? { kind: "unconfirmed" });
    } finally { release(); }
  };
}

async function removeRequestedRow(nodeId: string, text: string, configPath: string, lockPath: string, lock: RunLock,
  credentialCurrent: () => boolean, recordStep: SelfRevokeRequest["recordStep"], writeOperations: ConfigWriteOperations | undefined): Promise<void> {
  let writeStarted: number | undefined;
  try {
    await removeMachineConfigRow({ nodeId, configPath, text, lockPath, lock,
      readText: async (path) => {
        const started = performance.now();
        try {
          const read = await readProtectedDocument(path, {});
          return read.kind === "present" ? read.text : undefined;
        } finally { recordStep?.("preWriteConfigRead", performance.now() - started); }
      },
      beforeWrite: () => {
        if (!credentialCurrent()) throw new SelfRevokeRefusal("validation");
        writeStarted = performance.now();
      },
      ...(writeOperations !== undefined ? { writeOperations } : process.platform === "win32" ? { writeOperations: createWindowsConfigWriteOperations() } : {}),
    });
  } catch (error) {
    throw new SelfRevokeRefusal(error instanceof Error && error.message === "Host config changed; rerun revocation" ? "config-changed" : writeStarted === undefined ? "validation" : "commit", undefined, { cause: error });
  } finally {
    if (writeStarted !== undefined) recordStep?.("configWrite", performance.now() - writeStarted);
  }
}

function excludeHost(config: Awaited<ReturnType<typeof readExactReloadConfig>>["config"], nodeId: string): void {
  if (config.daemon.nodeId === nodeId) throw new SelfRevokeRefusal("self");
  if (config.modelRelay?.gatewayNodeId === nodeId) throw new SelfRevokeRefusal("gateway-role");
}

async function requireSettledAdmissions(path: string, retained?: Readonly<{ nodeId: string; secretHash: string }>): Promise<void> {
  const read = await readProtectedDocument(path, {});
  if (read.kind !== "present") throw new SelfRevokeRefusal("validation");
  const record = JSON.parse(read.text) as unknown;
  if (!objectRecord(record) || record.version !== 1 || record.member !== undefined) throw new SelfRevokeRefusal("validation");
  if (record.admissions === undefined && retained === undefined) return;
  if (!Array.isArray(record.admissions) || !record.admissions.every((entry: unknown) => {
    if (!objectRecord(entry) || typeof entry.blocking !== "boolean" || entry.blocking) return false;
    if (!["intent", "credential", "published", "applied"].includes(String(entry.phase))) return false;
    return entry.resolution === undefined ? entry.phase === "applied"
      : objectRecord(entry.resolution) && ["admitted", "repaired"].includes(String(entry.resolution.kind))
        && Number.isSafeInteger(entry.resolution.generation) && (entry.resolution.generation as number) >= 0;
  })) throw new SelfRevokeRefusal("validation");
  if (retained !== undefined) {
    const selected: unknown = record.admissions.findLast((entry: unknown) => objectRecord(entry) && entry.nodeId === retained.nodeId
      && (entry.phase === "applied" || objectRecord(entry.resolution) && entry.resolution.kind === "admitted"));
    if (!objectRecord(selected) || selected.secretHash !== retained.secretHash) throw new SelfRevokeRefusal("validation");
  }
}

function objectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
