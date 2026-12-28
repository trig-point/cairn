import { requireNoMemberHandoff } from "./member-handoff-guard.ts";
import { admissionClock } from "./admission-probe.ts";
import { installWait } from "./install-progress.ts";
import { chmod, lstat, mkdir, mkdtemp, rm, rmdir } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { securePrivateDirectory } from "@cairn/host-service";
import { preflightCorpusHome } from "@cairn/contract/corpus-home-policy";
import { ConfigPublicationError, nodeConfigWriteOperations, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { CORPUS_STAGING_FOLDER_PREFIX } from "@cairn/contract/config";
import { createBootstrapTemplate } from "@cairn/corpus-core";
import { assertWriteAuthorized } from "@cairn/corpus-core/corpus-write-guard";
import { tryTakeRunLock } from "./backup/run-lock.ts";
import { requireAbsent, exclusiveCorpusMove, writeTemplate, corpusDirectoryIdentity } from "./corpus-files.ts";
import { preflightCorpusBootstrapInputs, type LocalCorpusInputs } from "./corpus-preflight.ts";
import { readLocalCorpusPending, writeCorpusPending, type LocalCorpusPending } from "./corpus-pending.ts";
import { refuseOlderInstall } from "./corpus-older-install.ts";
import { verifyCorpusFiles } from "./corpus-checkout.ts";
import { commitCorpusConfig } from "./corpus-config.ts";
import { corpusSite, type CorpusInitContext } from "./corpus-context.ts";
import { createWindowsConfigWriteOperations, type WindowsPrivatePublicationProcess } from "./windows-private-publication.ts";
import { initializeCorpusWriteLock } from "./corpus-lock-init.ts";
import { markInstallReceipt, recordInstallWrite } from "./install-receipt-writes.ts";
import { nativeDirectoryProtection } from "./corpus-private-directories.ts";
export type { CorpusInitContext } from "./corpus-context.ts";

export const STAGING_PREFIX = CORPUS_STAGING_FOLDER_PREFIX;

export const CORPUS_USAGE = "  cairn corpus init (creates the installed host's corpus; destination must be absent or owned by this install)";

export function createCorpusWriteOperations(platform: NodeJS.Platform, runner?: WindowsPrivatePublicationProcess): ConfigWriteOperations {
  return platform === "win32" ? createWindowsConfigWriteOperations(runner) : nodeConfigWriteOperations;
}

export async function runCorpusCommand(argumentsList: readonly string[], supplied: CorpusInitContext, propagatePublicationFailure = false): Promise<number> {
  const context = supplied.writeOperations === undefined ? { ...supplied, writeOperations: createCorpusWriteOperations(supplied.platform) } : supplied;
  if (argumentsList.length !== 1 || argumentsList[0] !== "init") { context.print(CORPUS_USAGE); return 2; }
  try {
    await installWait(context, "Checking corpus home", context.progressClock ?? admissionClock, () => preflightCorpusHome(context.environment, context.platform));
    if (context.platform !== "darwin" && context.platform !== "win32") throw new Error("CORPUS_INIT_PLATFORM_UNSUPPORTED: only native darwin and win32 are qualified; nothing was written");
    const initial = await installWait(context, "Checking corpus inputs", context.progressClock ?? admissionClock, async () => {
      const inputs = await preflightCorpusBootstrapInputs(context);
      await localPending(inputs, context);
      return inputs;
    });
    const lock = await installWait(context, "Acquiring corpus install lock", context.progressClock ?? admissionClock, () => tryTakeRunLock(initial.paths.lockPath, "cairn corpus init"), result => result.kind === "held");
    if (lock.kind !== "held") throw new Error(lock.kind === "busy" ? "install-running" : "CORPUS_INSTALL_LOCK_UNAVAILABLE");
    try {
      await requireNoMemberHandoff(context.environment);
      await chmod(initial.paths.lockPath, 0o600);
      const current = await installWait(context, "Rechecking corpus inputs", context.progressClock ?? admissionClock, () => preflightCorpusBootstrapInputs(context));
      await bootstrapLocalUnderLock(current, context);
      await installWait(context, "Completing corpus receipt", context.progressClock ?? admissionClock, () => markInstallReceipt(corpusSite(context), "end"));
    } finally { lock.lock.release(); }
    return 0;
  } catch (error) {
    if (propagatePublicationFailure && error instanceof ConfigPublicationError) throw error;
    const verdict = error instanceof ConfigPublicationError && error.outcome === "unconfirmed" ? "unconfirmed" : "refused";
    context.print(`cairn corpus init ${verdict}: ${error instanceof Error ? error.message : "CORPUS_INIT_FAILED"}`);
    return 1;
  }
}

async function requireUnrecordedRootAbsent(inputs: LocalCorpusInputs): Promise<void> {
  try { await requireAbsent(inputs.root); }
  catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith("CORPUS_PATH_EXISTS")) throw error;
    throw new Error(`CORPUS_PATH_EXISTS: ${inputs.root} was not created by this install`, { cause: error });
  }
}

export async function inspectCorpusInitialization(context: CorpusInitContext): Promise<boolean> {
  await preflightCorpusHome(context.environment, context.platform);
  const inputs = await preflightCorpusBootstrapInputs(context);
  const record = await localPending(inputs, context);
  if (record === undefined) return false;
  await verifyLocalDirectory(await recordedLocation(record), record);
  if (!record.completed || record.nodeId !== inputs.nodeId) return false;
  await verifyLocalDirectory(record.root, record);
  await initializeCorpusWriteLock(record, inputs, context);
  const plan = await protection(context).plan(record.root);
  if (plan.kind === "refuse") throw new Error(`CORPUS_PATH_UNSAFE: ${record.root}: ${plan.reason}`);
  return plan.kind === "unchanged" && inputs.config.corpus?.canonicalNodeId === inputs.nodeId
    && inputs.config.connector?.corpusPublisher?.nodePath === inputs.command.nodePath
    && inputs.config.connector.corpusPublisher.serverPath === inputs.command.serverPath
    && await assertWriteAuthorized(record.root, context.environment) === record.root;
}

function protection(context: CorpusInitContext) {
  return context.directoryProtection ?? nativeDirectoryProtection;
}

async function prepareCorpusFiles(inputs: LocalCorpusInputs, context: CorpusInitContext) {
  await mkdir(dirname(inputs.root), { recursive: true, mode: 0o700 });
  const temporary = await stagingFolder(dirname(inputs.root), context.platform);
  // Its name is known only once made; a failed init keeps it to resume, so uninstall must be able to find it.
  try { await recordInstallWrite(corpusSite(context), { kind: "folder", path: temporary }, "created"); }
  catch (error) { await rm(temporary, { recursive: true, force: true }); throw error; }
  const metadata = await corpusDirectoryIdentity(temporary);
  const parent = await corpusDirectoryIdentity(dirname(inputs.root));
  if (metadata.dev !== parent.dev) throw new Error("CORPUS_MOVE_CROSS_DEVICE_OR_UNSAFE");
  const template = createBootstrapTemplate();
  await writeTemplate(temporary, template);
  return { temporary, device: String(metadata.dev), inode: String(metadata.ino), template };
}

// The staging folder becomes the corpus root. mkdtemp gives it the token's default owner, which is Administrators
// in an elevated shell, so on Windows it is created owned by this user instead (CAI-6254).
export async function stagingFolder(parent: string, platform: NodeJS.Platform, prefix = STAGING_PREFIX): Promise<string> {
  if (platform !== "win32") return mkdtemp(join(parent, prefix));
  const temporary = join(parent, `${prefix}${randomBytes(6).toString("hex")}`);
  await requireAbsent(temporary);
  try { await securePrivateDirectory(temporary, { platform }); }
  catch (error) {
    // Nothing records the folder yet, so a failed owner or access check would strand it. Non-recursive: it is empty.
    await rmdir(temporary).catch(() => undefined);
    throw error;
  }
  return temporary;
}

async function recordedLocation(record: LocalCorpusPending): Promise<string> {
  try { await lstat(record.root); return record.root; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return record.temporary; }
}

async function localPending(inputs: LocalCorpusInputs, context: CorpusInitContext): Promise<LocalCorpusPending | undefined> {
  const record = await readLocalCorpusPending(inputs.paths.corpusBootstrapPath, createBootstrapTemplate(), context.platform)
    .catch((error: unknown) => refuseOlderInstall(error, inputs.paths.corpusBootstrapPath));
  if (record === undefined) await requireUnrecordedRootAbsent(inputs);
  else {
    const mismatch = (cause?: unknown) => new Error(`CORPUS_PENDING_IDENTITY_MISMATCH: ${inputs.paths.corpusBootstrapPath} records ${record.root} for node ${record.nodeId}; move the record and folder away and rerun setup`, { cause });
    if (record.root !== inputs.root || dirname(record.temporary) !== dirname(inputs.root)
      || !record.temporary.startsWith(join(dirname(inputs.root), STAGING_PREFIX))
      || (record.nodeId !== inputs.nodeId && !record.completed)) throw mismatch();
    if (record.nodeId !== inputs.nodeId) {
      try { await verifyLocalDirectory(record.root, record); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT"
          || (error instanceof Error && error.message.startsWith("CORPUS_CHECKOUT_IDENTITY_CHANGED:"))) throw mismatch(error);
        throw error;
      }
    }
  }
  return record;
}

async function verifyLocalDirectory(path: string, record: LocalCorpusPending): Promise<void> {
  const metadata = await corpusDirectoryIdentity(path);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || String(metadata.dev) !== record.device || String(metadata.ino) !== record.inode
    || (process.getuid !== undefined && metadata.uid !== BigInt(process.getuid()))) throw new Error(`CORPUS_CHECKOUT_IDENTITY_CHANGED: ${path}`);
}

async function bootstrapLocalUnderLock(inputs: LocalCorpusInputs, context: CorpusInitContext): Promise<void> {
  const existing = await installWait(context, "Checking corpus initialization", context.progressClock ?? admissionClock, () => localPending(inputs, context));
  const record = existing ?? await installWait(context, "Preparing corpus files", context.progressClock ?? admissionClock, async () => {
    const prepared: LocalCorpusPending = { ...await prepareCorpusFiles(inputs, context), version: 3, writeLockInitialized: false, completed: false,
      phase: "preparation", nodeId: inputs.nodeId, root: inputs.root };
    await writeCorpusPending(inputs.paths.corpusBootstrapPath, prepared, false, context.writeOperations);
    await context.observe?.("preparation");
    return prepared;
  });
  if (!record.completed) {
    const moving = record;
    await installWait(context, "Moving corpus files", context.progressClock ?? admissionClock, async () => {
      const location = await recordedLocation(moving);
      await verifyLocalDirectory(location, moving);
      if (moving.phase === "preparation") await verifyCorpusFiles(location, moving.template);
      if (location !== moving.root) await (context.move ?? ((source, destination) => exclusiveCorpusMove(source, destination, context.platform)))(location, moving.root);
      if (moving.phase === "preparation") {
        moving.phase = "moved";
        await writeCorpusPending(inputs.paths.corpusBootstrapPath, moving, true, context.writeOperations);
        await context.observe?.("moved");
      }
    });
  }
  await installWait(context, "Protecting corpus directory", context.progressClock ?? admissionClock, async () => {
    await verifyLocalDirectory(record.root, record);
    await protection(context).protect(record.root);
  });
  await installWait(context, "Publishing corpus config", context.progressClock ?? admissionClock, async () => {
    await commitCorpusConfig(inputs, context);
    if (await assertWriteAuthorized(record.root, context.environment) !== record.root) throw new Error("CORPUS_GUARD_IDENTITY_CHANGED");
    if (!record.completed) {
      record.phase = "config";
      await writeCorpusPending(inputs.paths.corpusBootstrapPath, record, true, context.writeOperations);
      await context.observe?.("config");
    }
  });
  await installWait(context, "Completing corpus initialization", context.progressClock ?? admissionClock, async () => {
    await initializeCorpusWriteLock(record, inputs, context, () => verifyLocalDirectory(record.root, record));
    if (record.nodeId !== inputs.nodeId) {
      record.nodeId = inputs.nodeId;
      await writeCorpusPending(inputs.paths.corpusBootstrapPath, record, true, context.writeOperations);
    }
    if (!record.completed) {
      record.completed = true;
      record.phase = "complete";
      await writeCorpusPending(inputs.paths.corpusBootstrapPath, record, true, context.writeOperations);
      await context.observe?.("complete");
    }
  });
  context.print(`Corpus ready: ${record.root}`);
}
